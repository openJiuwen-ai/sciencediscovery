import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runnerProcess, runnerToken } from "../../../test/helpers/runner-process.js";
import { SessionStore } from "./store.js";
import { encryptSecretValue } from "./store/secrets.js";
import { apiFixture } from "./http.fixture.js";

test("R2-STORE-004 real API restarts preserve a failed legacy credential migration and later authenticate to an actual Runner", async context => {
  const token = runnerToken;
  const runner = await runnerProcess(context, { bwrapPath: "bwrap", sandboxProvider: undefined, execTimeoutMs: 60_000, maxWorkspaceBytes: 10_737_418_240 });
  const port = Number(new URL(runner.origin).port);
  for (const variant of ["healthy", "insert-fault", "unreadable", "already-migrated"]) {
    const api = await apiFixture(context); await api.stop();
    const store = new SessionStore(api.root); await store.load();
    const host = await store.registerRemoteHost({ alias: `owned-${variant}`, connectionKind: "direct", endpoint: { host: "127.0.0.1", port, protocol: "http" }, token, error: "not probed" });
    const db = store.getConfigurationDatabase();
    if (variant !== "already-migrated") db.prepare("DELETE FROM remote_host_credentials WHERE host_id=?").run(host.id);
    const key = (store as unknown as { secretKey: Buffer }).secretKey;
    db.prepare("INSERT INTO remote_host_secrets (host_id, encrypted_token) VALUES (?,?)").run(host.id, variant === "unreadable" ? "not-a-valid-owned-ciphertext" : encryptSecretValue(key, `remote-host:${host.id}`, token));
    if (variant === "insert-fault") db.exec("CREATE TRIGGER owned_fail_token_migration BEFORE INSERT ON remote_host_credentials BEGIN SELECT RAISE(FAIL,'owned migration target INSERT fault'); END");
    store.close(); await api.start();
    if (variant === "insert-fault") {
      const unavailable = await api.request("/api/projects"); assert.equal(unavailable.status, 503); assert.ok(!(await unavailable.text()).includes(token));
      await api.stop();
      const disk = new DatabaseSync(resolve(api.root, "catalog.sqlite"));
      assert.equal((disk.prepare("SELECT COUNT(*) AS n FROM remote_host_secrets WHERE host_id=?").get(host.id) as { n: number }).n, 1);
      assert.equal((disk.prepare("SELECT COUNT(*) AS n FROM remote_host_credentials WHERE host_id=?").get(host.id) as { n: number }).n, 0);
      disk.exec("DROP TRIGGER owned_fail_token_migration"); disk.close(); await api.start();
    }
    const response = await api.request(`/api/remote-hosts/${host.id}/probe`, { method: "POST" });
    const body = await response.text(); assert.ok(!body.includes(token), "no public credential disclosure");
    if (variant === "unreadable") {
      assert.equal(response.status, 400); assert.match(JSON.parse(body).error, /token/);
    } else {
      assert.equal(response.status, 200, body); const probed = JSON.parse(body);
      assert.equal(probed.status, "ready", body); assert.equal(probed.capabilities.runnerCommandAvailable, true);
    }
    await api.stop();
    const reopened = new SessionStore(api.root); await reopened.load(); await reopened.ensureSecretKey();
    assert.equal(reopened.remoteHostToken(host.id), variant === "unreadable" ? undefined : token);
    const recoveredDb = reopened.getConfigurationDatabase();
    assert.equal((recoveredDb.prepare("SELECT COUNT(*) AS n FROM remote_host_secrets WHERE host_id=?").get(host.id) as { n: number }).n, 0);
    const rows = recoveredDb.prepare("SELECT * FROM remote_host_credentials WHERE host_id=?").all(host.id);
    assert.equal(rows.length, variant === "unreadable" ? 0 : 1); assert.ok(!JSON.stringify(rows).includes(token)); reopened.close();
    await api.start();
    if (variant !== "unreadable") assert.equal((await api.request(`/api/remote-hosts/${host.id}/probe`, { method: "POST" })).status, 200);
    await api.stop();
  }
});
