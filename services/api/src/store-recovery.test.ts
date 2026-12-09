import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SessionStore } from "./store.js";
import { encryptSecretValue } from "./store/secrets.js";

const exec = promisify(execFile);
// Supporting persistence regressions. These do not claim the full UI/Runner
// journeys in R2-STORE-001..004; their remaining boundaries are tracked separately.
async function fixture(context: { after(fn: () => Promise<unknown>): void }) {
  const root = await mkdtemp(resolve(tmpdir(), "round2-store-recovery-"));
  const stores: SessionStore[] = [];
  const open = async () => { const store = new SessionStore(root); stores.push(store); await store.load(); return store; };
  context.after(async () => { for (const store of stores) { try { store.close(); } catch {} } await rm(root, { recursive: true, force: true }); });
  const store = await open();
  const project = await store.createProject("owned recovery fixture");
  const session = await store.createSession(project.id, "recovery", {}, {}, { allowUnconfiguredModel: true });
  return { root, store, session, open };
}

test("R2-STORE-001 supporting regression: unsafe version repair terminates without changing durable identities", async context => {
  for (const values of [[1, 1, 1], [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER - 1], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]]) {
    const { root, store, session } = await fixture(context);
    const published = [];
    for (let index = 0; index < values.length; index++) published.push(await store.createArtifactVersion({
      sessionId: session.id, logicalName: "counts.csv", kind: "dataset", mediaType: "text/csv",
      content: { hash: String(index + 1).repeat(64), size: index + 1 },
    }));
    store.close();
    const db = new DatabaseSync(resolve(root, "catalog.sqlite"));
    const readCatalog = () => (db.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string }).json;
    const catalog = JSON.parse(readCatalog());
    catalog.artifactVersions.forEach((entry: { version: number }, index: number) => { assert.ok(index < values.length); entry.version = values[index]!; });
    db.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(catalog));
    const before = readCatalog();
    const program = `import { SessionStore } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
      const store = new SessionStore(process.argv[1]);
      try { await store.load(); const rows = store.listArtifactVersions(process.argv[2], process.argv[3]); console.log(JSON.stringify({ rows })); }
      catch(error) { console.log(JSON.stringify({ error: error.message })); } finally { store.close(); }`;
    try {
      const { stdout } = await exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program, root, session.id, published[0]!.artifact.id], { timeout: 8_000 });
      const outcome = JSON.parse(stdout.trim().split("\n").at(-1)!);
      if (outcome.error) {
        assert.match(outcome.error, /safe integer|version.*exhaust/i);
        assert.equal(readCatalog(), before, "refused repair preserves the entire durable catalog");
      } else {
        const rows = outcome.rows as Array<{ id: string; version: number; content: { hash: string } }>;
        assert.equal(new Set(rows.map(row => row.version)).size, values.length);
        assert.ok(rows.every(row => Number.isSafeInteger(row.version) && row.version > 0));
        assert.deepEqual(rows.map(row => [row.id, row.content.hash]).sort(), published.map(row => [row.version.id, row.version.content.hash]).sort());
        const reopened = new SessionStore(root); await reopened.load();
        assert.deepEqual(reopened.listArtifactVersions(session.id, published[0]!.artifact.id), rows); reopened.close();
      }
    } finally { db.close(); }
  }
});

test("R2-STORE-002 supporting regression: concurrent message and checkpoint mutations survive restart", async context => {
  const { store, session, open } = await fixture(context);
  const [user, checkpoint] = await Promise.all([
    store.appendMessage(session.id, "user", "persist the user message"),
    store.appendReviewerCheckpointMessage(session.id, "owned-checkpoint", "owned-tool-call"),
  ]);
  assert.deepEqual(new Set((await store.readMessages(session.id)).map(row => row.id)), new Set([user.id, checkpoint.id]));
  const [, second] = await Promise.all([
    store.updateReviewerCheckpointProgress(session.id, checkpoint.id, { artifactLogicalName: "report.md", queued: 2, completed: 0, failed: 0, total: 2 }),
    store.appendMessage(session.id, "assistant", "persist the agent response"),
  ]);
  const [, third] = await Promise.all([
    store.updateReviewerCheckpointMessage(session.id, checkpoint.id, { content: "review completed", status: "completed" }),
    store.appendMessage(session.id, "user", "next user message"),
  ]);
  store.close();
  const reopened = await open(); const messages = await reopened.readMessages(session.id);
  assert.deepEqual(messages.map(row => row.id).sort(), [user.id, checkpoint.id, second.id, third.id].sort());
  assert.equal(messages.find(row => row.id === checkpoint.id)?.reviewerCheckpoint?.status, "completed");
  assert.equal(messages.find(row => row.id === checkpoint.id)?.content, "review completed");
});

test("R2-STORE-003 supporting regression: an authorization INSERT failure does not poison the next authorization", async context => {
  const { store, session, open } = await fixture(context);
  await store.setApprovalMode(session.id, "always_allow");
  const db = store.getConfigurationDatabase();
  db.exec("CREATE TRIGGER owned_fail_authorization BEFORE INSERT ON permission_authorizations BEGIN SELECT RAISE(FAIL, 'owned authorization storage fault'); END");
  await assert.rejects(store.requestPermission(session.id, "code", "first-owned-code", "first request"), /owned authorization storage fault/);
  assert.equal(store.listPermissionAuthorizations(session.id).length, 0);
  db.exec("DROP TRIGGER owned_fail_authorization");
  const next = await store.requestPermission(session.id, "code", "second-owned-code", "second request");
  assert.equal(next.allowed, true);
  assert.equal(store.listPermissionAuthorizations(session.id).length, 1);
  store.close(); const reopened = await open();
  assert.deepEqual(reopened.listPermissionAuthorizations(session.id).map(row => row.resource), ["second-owned-code"]);
});

test("R2-STORE-004 supporting regression: failed legacy token persistence is recoverable after restart", async context => {
  const { root, store, open } = await fixture(context);
  const host = await store.registerRemoteHost({ alias: "owned-local-runner", connectionKind: "direct", endpoint: { host: "127.0.0.1", port: 44444, protocol: "http" }, token: "owned-dummy-token", error: "not probed" });
  const db = store.getConfigurationDatabase();
  const secretKey = (store as unknown as { secretKey: Buffer }).secretKey;
  db.prepare("DELETE FROM remote_host_credentials WHERE host_id = ?").run(host.id);
  db.prepare("INSERT INTO remote_host_secrets (host_id, encrypted_token) VALUES (?, ?)").run(host.id, encryptSecretValue(secretKey, `remote-host:${host.id}`, "owned-dummy-token"));
  db.exec("CREATE TRIGGER owned_fail_migration BEFORE INSERT ON remote_host_credentials BEGIN SELECT RAISE(FAIL, 'owned credential storage fault'); END");
  store.close();
  const failed = new SessionStore(root);
  await assert.rejects(failed.load(), /owned credential storage fault/); failed.close();
  const disk = new DatabaseSync(resolve(root, "catalog.sqlite"));
  assert.equal((disk.prepare("SELECT COUNT(*) AS n FROM remote_host_secrets WHERE host_id = ?").get(host.id) as { n: number }).n, 1);
  assert.equal((disk.prepare("SELECT COUNT(*) AS n FROM remote_host_credentials WHERE host_id = ?").get(host.id) as { n: number }).n, 0);
  disk.exec("DROP TRIGGER owned_fail_migration"); disk.close();
  const recovered = await open();
  assert.equal(recovered.remoteHostToken(host.id), "owned-dummy-token");
  assert.equal((recovered.getConfigurationDatabase().prepare("SELECT COUNT(*) AS n FROM remote_host_secrets").get() as { n: number }).n, 0);
  const encrypted = JSON.stringify(recovered.getConfigurationDatabase().prepare("SELECT * FROM remote_host_credentials").all());
  assert.ok(!encrypted.includes("owned-dummy-token"));
  recovered.close();
  const reopened = await open();
  // With no legacy rows left, startup defers key resolution until a credential reader needs it.
  await reopened.ensureSecretKey();
  assert.equal(reopened.remoteHostToken(host.id), "owned-dummy-token");
});

test("R2-STORE-003 supporting transaction controls: rejected decisions and mode changes roll back memory together with SQLite", async context => {
  for (const operation of ["allow_once", "allow_matching", "always_allow"] as const) {
    const { store, session, open } = await fixture(context);
    await store.setApprovalMode(session.id, "ask_for_dangerous");
    const pending = await store.requestPermission(session.id, "code", "owned-transaction-code", "owned transaction request", { executionId: "owned-execution" });
    assert.equal(pending.allowed, false); if (pending.allowed) throw new Error("fixture did not create a pending permission");
    const before = structuredClone({ session: store.getSession(session.id), requests: store.listPermissionRequests(session.id), grants: store.listPermissionGrants() });
    const db = store.getConfigurationDatabase();
    db.exec("CREATE TRIGGER owned_fail_transaction BEFORE INSERT ON permission_authorizations BEGIN SELECT RAISE(FAIL,'owned permission transaction fault'); END");
    const perform = () => operation === "always_allow" ? store.setApprovalMode(session.id, operation) : store.decidePermissionRequest(pending.request.id, operation);
    await assert.rejects(perform(), /owned permission transaction fault/);
    assert.deepEqual(store.getSession(session.id), before.session, "failed authorization cannot leave an in-memory mode/epoch change");
    assert.deepEqual(store.listPermissionRequests(session.id), before.requests, "failed decision remains pending");
    assert.deepEqual(store.listPermissionGrants(), before.grants, "failed decision creates no in-memory grant");
    assert.equal(store.listPermissionAuthorizations(session.id).length, 0);
    db.exec("DROP TRIGGER owned_fail_transaction");
    await perform(); assert.equal(store.listPermissionAuthorizations(session.id).length, 1);
    assert.equal(store.getPermissionRequest(pending.request.id)?.state, "allowed");
    const after = { session: store.getSession(session.id), requests: store.listPermissionRequests(session.id), grants: store.listPermissionGrants(), authorizations: store.listPermissionAuthorizations(session.id) };
    store.close(); const reopened = await open();
    // Compare the durable/public JSON shape: reload may materialize optional
    // undefined settings keys, which carry no serialized value.
    assert.deepEqual(JSON.parse(JSON.stringify({ session: reopened.getSession(session.id), requests: reopened.listPermissionRequests(session.id), grants: reopened.listPermissionGrants(), authorizations: reopened.listPermissionAuthorizations(session.id) })), JSON.parse(JSON.stringify(after)));
  }
});
