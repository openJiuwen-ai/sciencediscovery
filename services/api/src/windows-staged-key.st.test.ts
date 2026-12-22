import { boundPort, requireValue } from "../../../test/helpers/st-assertions.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { generateSshKeyPair, hostKeyFingerprint, SshConnection } from "@sciencediscovery/executor";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
import { SessionStore } from "./store.js";

const execute = promisify(execFile);
async function acl(path: string) {
  const script = "$ErrorActionPreference='Stop'; $p=$env:ROUND2_OWNED_ACL_PATH; $a=if([System.IO.Directory]::Exists($p)){[System.IO.Directory]::GetAccessControl($p)}else{[System.IO.File]::GetAccessControl($p)}; $sid=[System.Security.Principal.SecurityIdentifier]; [pscustomobject]@{owner=$a.GetOwner($sid).Value;protected=$a.AreAccessRulesProtected;allowed=@($a.GetAccessRules($true,$true,$sid) | Where-Object AccessControlType -eq Allow | ForEach-Object {$_.IdentityReference.Value})} | ConvertTo-Json -Compress";
  const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, env: { ...process.env, ROUND2_OWNED_ACL_PATH: path } });
  return JSON.parse(stdout) as { owner: string; protected: boolean; allowed: string[] };
}

test("R2-SAPI-002 actual Windows generated SSH keys have owner ACLs and are consumed only after encrypted registration and update", async context => {
  const directory = await mkdtemp(join(tmpdir(), "第二轮 SSH keys "));
  const api = await agentApiFixture(context, { model: "owned-windows-model", token: "owned-windows-token" }, { dataDir: directory });
  context.after(async () => { await api.stop(); await rm(directory, { recursive: true, force: true }); });
  const generate = async () => {
    const response = await api.json("/api/remote-hosts/generate-key", {}, "POST"); assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json() as { privateKeyPath: string; publicKey: string }; assert.ok(!JSON.stringify(result).includes("PRIVATE KEY")); return result;
  };
  const generated = await generate(); const original = await readFile(generated.privateKeyPath, "utf8");
  const fileAcl = await acl(generated.privateKeyPath), directoryAcl = await acl(dirname(generated.privateKeyPath));
  const db = new DatabaseSync(join(directory, "catalog.sqlite"));
  try {
    db.exec("CREATE TRIGGER owned_key_insert_failure BEFORE INSERT ON remote_host_credentials WHEN NEW.kind='privateKey' BEGIN SELECT RAISE(ABORT,'owned key save failure'); END");
    const failed = await api.json("/api/remote-hosts", { alias: "127.0.0.1", port: 1, username: "owned", privateKeyPath: generated.privateKeyPath }, "POST");
    assert.equal(failed.status, 500); assert.equal(await readFile(generated.privateKeyPath, "utf8"), original);
    db.exec("DROP TRIGGER owned_key_insert_failure");
  } finally { db.close(); }
  const registered = await api.json("/api/remote-hosts", { alias: "127.0.0.1", port: 1, username: "owned", privateKeyPath: generated.privateKeyPath }, "POST");
  assert.equal(registered.status, 201, await registered.clone().text()); const host = await registered.json() as { id: string; hasPrivateKey: boolean }; assert.equal(host.hasPrivateKey, true);
  await assert.rejects(access(generated.privateKeyPath), { code: "ENOENT" });
  for (const descriptor of [fileAcl, directoryAcl]) { assert.equal(descriptor.protected, true, JSON.stringify(descriptor)); assert.deepEqual([...new Set(descriptor.allowed)], [descriptor.owner]); }
  const update = await generate(); const updatedMaterial = await readFile(update.privateKeyPath, "utf8");
  const updated = await api.json(`/api/remote-hosts/${host.id}/credentials`, { privateKeyPath: update.privateKeyPath }); assert.equal(updated.status, 200);
  await assert.rejects(access(update.privateKeyPath), { code: "ENOENT" });
  const own = join(directory, "用户自有 keys", "my own key"); await mkdir(dirname(own)); await import("node:fs/promises").then(fs => fs.writeFile(own, updatedMaterial));
  const ownUpdate = await api.json(`/api/remote-hosts/${host.id}/credentials`, { privateKeyPath: own }); assert.equal(ownUpdate.status, 200); assert.equal(await readFile(own, "utf8"), updatedMaterial);
  await api.stop(); await api.start(); await api.stop();
  const store = new SessionStore(directory); await store.load();
  let stored: string | undefined;
  try { stored = store.remoteHostSecret(host.id, "privateKey"); assert.equal(stored, updatedMaterial); } finally { store.close(); }
  const atRest = new DatabaseSync(join(directory, "catalog.sqlite"));
  try { const rows = atRest.prepare("SELECT encrypted_value FROM remote_host_credentials WHERE host_id=? AND kind='privateKey'").all(host.id); assert.equal(rows.length, 1); assert.ok(!JSON.stringify(rows).includes(updatedMaterial)); } finally { atRest.close(); }
  // The reopened encrypted credential authenticates a real SSH protocol client.
  const ssh2 = createRequire(new URL("../../../packages/executor/package.json", import.meta.url))("ssh2");
  const serverKey = generateSshKeyPair("owned server"), parsed = ssh2.utils.parseKey(serverKey.privateKey), clientKey = ssh2.utils.parseKey(stored);
  let authenticated = 0; const connections = new Set<any>();
  const server = new ssh2.Server({ hostKeys: [serverKey.privateKey] }, (connection: any) => {
    connections.add(connection); connection.on("error", () => undefined); connection.on("close", () => connections.delete(connection));
    connection.on("authentication", (auth: any) => {
      if (auth.method !== "publickey" || auth.username !== "owned" || !auth.key.data.equals(clientKey.getPublicSSH())) return auth.reject(["publickey"]);
      if (auth.signature && !clientKey.verify(auth.blob, auth.signature)) return auth.reject(["publickey"]);
      if (auth.signature) { authenticated++; } auth.accept();
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const connection = await SshConnection.open({ destination: "127.0.0.1", port: boundPort(server), credentials: { username: "owned", privateKey: requireValue(stored, "stored") }, trustedHostKey: { algorithm: "ssh-ed25519", fingerprint: hostKeyFingerprint(parsed.getPublicSSH()) } });
    connection.close(); assert.equal(authenticated, 1);
  } finally { for (const connection of connections) { connection.end(); } await new Promise<void>(done => server.close(done)); }
});
