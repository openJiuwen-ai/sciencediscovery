// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// [F5/F6] Behavioral coverage for the synchronous credential readers that
// sit OUTSIDE the http secret-surface allowlist. Live regression context:
// the lazy key resolution (W33/W34) means a fresh SessionStore over a data
// dir with ciphertext has no key until a secrets surface is touched; the
// main-path entry points (createSession, run start, scheduled-work
// completion) read getModelApiToken synchronously and used to throw
// "Model credential storage is not initialized" instead of answering. The
// platform-completion test on main (a75d68ea) pinned the reload shape —
// after store.close()/load() the first request must still resolve — and
// it caught this on the merge ref. These tests pin the same shape for the
// store-level entries without spinning the http layer.
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import { mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { SessionStore } from "./store.js";

async function fixtureDir(context: { after(hook: () => Promise<void>): void }, name: string): Promise<string> {
  const root = resolve(process.cwd(), ".tmp", `${name}-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("createSession resolves the key on a data dir with ciphertext and no prior secret-surface touch", async (context) => {
  const root = await fixtureDir(context, "create-session-secret-entry");
  const store = new SessionStore(root);
  await store.load();
  // A model with a token writes a model_secrets row — the data dir now holds
  // ciphertext, exactly the returning-user shape the lazy design targets.
  // (createModel itself resolves the key; the point is what happens AFTER a
  // reload, when the key is lazy again.)
  const model = await store.createModel({
    name: "Token model", model: "token-model", baseUrl: "https://token.example/v1",
    apiToken: "sk-" + randomUUID(),
  });
  const project = await store.createProject("P");
  await store.createSession(project.id, "S", { modelId: model.id }, {}, { allowUnconfiguredModel: true });
  await store.whenWritesSettle();
  store.close();
  // Reload: the key is unresolved again (lazy). createSession's token check
  // must resolve it instead of throwing "not initialized".
  const reopened = new SessionStore(root);
  await reopened.load();
  const session = await reopened.createSession(project.id, "S2", { modelId: model.id }, {}, { allowUnconfiguredModel: true });
  if (!session.id) throw new Error("session was not created");
  const token = reopened.getModelApiToken(model.id);
  if (token === undefined) throw new Error("token read after reload must resolve the key");
  reopened.close();
});

test("a failed key resolution is not memoized — the next ensureSecretKey retries", async (context) => {
  const root = await fixtureDir(context, "secret-key-rejection-retry");
  // A key file of the wrong length fails resolution ("invalid length").
  // The store must NOT cache that rejection: repairing the file and calling
  // ensureSecretKey again has to succeed (one transient failure must not
  // kill every credential read until restart — F6).
  const keyPath = resolve(root, "model-secrets.key");
  await writeFile(keyPath, Buffer.alloc(8, 1)); // wrong length on purpose
  const store = new SessionStore(root);
  await store.load();
  let firstFailed = false;
  try {
    await store.ensureSecretKey();
  } catch {
    firstFailed = true; // expected: invalid length
  }
  if (!firstFailed) throw new Error("the corrupt key file must fail the first resolution");
  // Repair the file with a valid raw 32-byte key; the next call must retry
  // the resolution instead of replaying the cached rejection.
  await writeFile(keyPath, Buffer.alloc(32, 7));
  await store.ensureSecretKey();
  const token = store.getModelApiToken("no-such-model");
  if (token !== undefined) throw new Error("unexpected token for an unknown model");
  store.close();
});
