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

import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import type { InkStroke, ModelProfile } from "@sciencediscovery/schema";

import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { RunTokenRegistry } from "../evolution/llm-proxy.js";
import { resolveMcpPython } from "../mcp/node-client.js";
import { InkService, runWorker, workerSpawnOptions, type WorkerRunner } from "./service.js";

const { after, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const cleanups: Array<() => Promise<unknown>> = [];
after(async () => { for (const fn of cleanups.splice(0)) await fn(); });

const VISION = { id: "vision-1", model: "provider-vision", name: "Vision", vision: true } as ModelProfile;
const TEXT_ONLY = { id: "text-1", model: "provider-text", name: "Text only", vision: false } as ModelProfile;
const STROKE: InkStroke = { id: "s1", pointerId: 1, pointerType: "pen", points: [[1, 2, 0.5, 0, 0, 0], [3, 4, 0.5, 0, 0, 8]], t0: 1 };
const PROFILES = { available: true, profiles: [{ description: "d", id: "mathematics", label: "Mathematics" }] };

async function fixture(run: WorkerRunner, options: { keyless?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "ink-service-"));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const tokens = new RunTokenRegistry();
  const service = new InkService({
    apiOrigin: "http://127.0.0.1:4310",
    python: () => "/fake/python",
    run,
    stagingRoot: join(root, "staging"),
    store: {
      getModel: (id) => [VISION, TEXT_ONLY].find((model) => model.id === id),
      getModelApiToken: () => (options.keyless ? undefined : "sk-provider-secret"),
      workspacePath: () => workspace,
    },
    tokens,
  });
  return { root, service, tokens, workspace };
}

/** A worker that lists profiles and then answers each reading with `answer`. */
function worker(answer: (input: Record<string, any>, env: NodeJS.ProcessEnv) => { code: number; stdout: unknown }) {
  const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv; input: Record<string, any> | undefined }> = [];
  const run: WorkerRunner = async (_python, args, { env, input }) => {
    const parsed = input ? JSON.parse(input) as Record<string, any> : undefined;
    calls.push({ args, env, input: parsed });
    if (args.includes("--profiles")) return { code: 0, stderr: "", stdout: `${JSON.stringify(PROFILES)}\n` };
    const { code, stdout } = answer(parsed!, env);
    return { code, stderr: "", stdout: `${JSON.stringify(stdout)}\n` };
  };
  return { calls, run };
}

test("strokes are read through a grant of their own that dies with the reading", async () => {
  let granted: { readingId: string; token: string } | undefined;
  let tokens!: RunTokenRegistry;
  const { calls, run } = worker((input, env) => {
    const url = String(env.SCIENCE_AGENT_INK_MODEL_URL);
    const readingId = url.match(/\/internal\/ink-llm\/([^/]+)\/v1$/)![1]!;
    granted = { readingId, token: String(env.SCIENCE_AGENT_INK_MODEL_TOKEN) };
    const grant = tokens.resolve(readingId, granted.token);
    assert.equal(grant?.modelId, "vision-1");
    assert.equal(grant?.invocationKind, "ink-reading");
    assert.equal(grant?.maxBodyBytes, 12 * 1024 * 1024);
    assert.equal(grant?.standalone, true, "the reading's id keys the grant and is not recorded as a run");
    assert.deepEqual(grant?.thinking, { thinkingMode: "disabled" }, "a reading never thinks, whatever the model's profile says");
    return { code: 0, stdout: { items: null, kind: "expression", ok: true, png_path: null, text: "$x^2$", why: null } };
  });
  const made = await fixture(run);
  tokens = made.tokens;
  const reading = await made.service.read("s1", { modelId: "vision-1", source: { kind: "strokes", strokes: [STROKE] } });

  assert.equal(reading.ok, true);
  assert.equal(reading.kind, "expression");
  assert.equal(reading.text, "$x^2$");
  assert.equal(reading.profile, "mathematics");
  assert.equal(reading.modelName, "Vision");
  assert.equal(reading.items, undefined);
  const call = calls.find((entry) => !entry.args.includes("--profiles"))!;
  assert.deepEqual(call.args, ["-m", "sciencediscovery_gateway.ink_read"]);
  assert.equal(call.env.SCIENCE_AGENT_INK_MODEL, "provider-vision");
  assert.deepEqual(call.input?.source, { kind: "strokes", strokes: [STROKE] });
  assert.equal(call.input?.items, false);
  assert.equal(call.input?.language, null, "no language asked, none passed on");
  // The provider key never reaches the worker, and no proxy of the person's applies to loopback.
  assert.ok(!JSON.stringify(call.env).includes("sk-provider-secret"));
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy"]) assert.equal(call.env[name], undefined);
  assert.equal(made.tokens.resolve(granted!.readingId, granted!.token), undefined, "the grant is revoked after the reading");
  assert.deepEqual(await readdir(join(made.root, "staging")), [], "the staging directory is removed");
});

test("the rendered image and the items come back when asked, in the language asked", async () => {
  const { calls, run } = worker((input) => {
    const png = join(input.out_dir, "reading.png");
    writeFileSync(png, Buffer.from("png-bytes"));
    return { code: 0, stdout: { items: [{ kind: "claim", text: "x > 0" }, { kind: "", text: "dropped" }], kind: "group", ok: true, png_path: png, text: "a\n$b$" } };
  });
  const { service } = await fixture(run);
  const reading = await service.read("s1", { items: true, language: "zh-CN", modelId: "vision-1", source: { kind: "strokes", strokes: [STROKE] } });
  assert.equal(calls.find((entry) => !entry.args.includes("--profiles"))?.input?.language, "zh-CN");
  assert.equal(reading.png, Buffer.from("png-bytes").toString("base64"));
  assert.deepEqual(reading.items, [{ kind: "claim", text: "x > 0" }]);
});

test("an image in the workspace is read by its real path, and nothing outside it", async () => {
  const { calls, run } = worker(() => ({ code: 0, stdout: { kind: "diagram", ok: true, text: "A triangle." } }));
  const { root, service, workspace } = await fixture(run);
  await writeFile(join(workspace, "photo.png"), "png");
  await writeFile(join(root, "outside.png"), "png");
  await symlink(join(root, "outside.png"), join(workspace, "escape.png"));

  const reading = await service.read("s1", { modelId: "vision-1", source: { kind: "workspace-file", path: "photo.png" } });
  assert.equal(reading.text, "A triangle.");
  assert.deepEqual(calls.at(-1)?.input?.source, { kind: "image", path: resolve(workspace, "photo.png") });

  await assert.rejects(service.read("s1", { modelId: "vision-1", source: { kind: "workspace-file", path: "escape.png" } }),
    (error: any) => error.code === "INK_FILE_NOT_FOUND");
  await assert.rejects(service.read("s1", { modelId: "vision-1", source: { kind: "workspace-file", path: "missing.png" } }),
    (error: any) => error.code === "INK_FILE_NOT_FOUND");
  await writeFile(join(workspace, "huge.png"), Buffer.alloc(5 * 1024 * 1024 + 1));
  await assert.rejects(service.read("s1", { modelId: "vision-1", source: { kind: "workspace-file", path: "huge.png" } }),
    (error: any) => error.statusCode === 413);
});

test("a model that does not read images, or has no key, is refused before the worker runs", async () => {
  const { calls, run } = worker(() => ({ code: 0, stdout: { ok: true } }));
  const { service } = await fixture(run);
  await assert.rejects(service.read("s1", { modelId: "text-1", source: { kind: "strokes", strokes: [STROKE] } }),
    (error: any) => error.statusCode === 409 && error.code === "INK_MODEL_NOT_VISION" && /Text only is not marked as reading images/.test(error.message));
  await assert.rejects(service.read("s1", { modelId: "gone", source: { kind: "strokes", strokes: [STROKE] } }),
    (error: any) => error.code === "INK_MODEL_NOT_FOUND");
  await assert.rejects(service.read("s1", { modelId: "vision-1", source: { kind: "strokes", strokes: [] } }),
    (error: any) => error.statusCode === 400 && /nothing drawn/.test(error.message));
  const keyless = await fixture(run, { keyless: true });
  await assert.rejects(keyless.service.read("s1", { modelId: "vision-1", source: { kind: "strokes", strokes: [STROKE] } }),
    (error: any) => error.code === "INK_MODEL_NO_TOKEN");
  assert.equal(calls.filter((call) => !call.args.includes("--profiles")).length, 0);
});

test("without the library the status says so, and a reading is a 503 with the worker's sentence", async () => {
  const sentence = "Handwriting reading is not installed in this build: the stevin_ink library is missing.";
  const { service } = await fixture(async (_python, args) => (args.includes("--profiles")
    ? { code: 0, stderr: "", stdout: JSON.stringify({ available: false, profiles: [{ description: "d", id: "mathematics", label: "Mathematics" }], why: sentence }) }
    : { code: 3, stderr: "", stdout: JSON.stringify({ error: sentence }) }));
  const status = await service.status();
  assert.equal(status.available, false);
  assert.equal(status.why, sentence);
  await assert.rejects(service.read("s1", { modelId: "vision-1", source: { kind: "strokes", strokes: [STROKE] } }),
    (error: any) => error.statusCode === 503 && error.code === "INK_UNAVAILABLE" && error.message === sentence);
});

test("no Python at all is an unavailable status, not a crash", async () => {
  const root = await mkdtemp(join(tmpdir(), "ink-service-"));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  const service = new InkService({
    apiOrigin: "http://127.0.0.1:4310",
    python: () => { throw new Error("No Python interpreter for the bundled MCP servers."); },
    stagingRoot: root,
    store: { getModel: () => VISION, getModelApiToken: () => "k", workspacePath: () => root },
    tokens: new RunTokenRegistry(),
  });
  assert.deepEqual(await service.status(), { available: false, profiles: [], why: "No Python interpreter for the bundled MCP servers." });
});

test("a refusal, a crash and an unknown profile each say what happened", async () => {
  const refused = await fixture(worker(() => ({ code: 2, stdout: { error: "Only PNG and JPEG images can be read." } })).run);
  await assert.rejects(refused.service.read("s1", { modelId: "vision-1", source: { kind: "strokes", strokes: [STROKE] } }),
    (error: any) => error.statusCode === 400 && error.message === "Only PNG and JPEG images can be read.");
  const crashed = await fixture(worker(() => ({ code: 1, stdout: "Traceback" })).run);
  await assert.rejects(crashed.service.read("s1", { modelId: "vision-1", source: { kind: "strokes", strokes: [STROKE] } }),
    (error: any) => error.statusCode === 502 && error.code === "INK_WORKER_FAILED");
  await assert.rejects(refused.service.read("s1", { modelId: "vision-1", profile: "chemistry", source: { kind: "strokes", strokes: [STROKE] } }),
    (error: any) => error.statusCode === 400 && /chemistry/.test(error.message));
});

test("one reading at a time per conversation", async () => {
  let release!: () => void;
  const held = new Promise<void>((settle) => { release = settle; });
  const { service } = await fixture(async (_python, args) => {
    if (args.includes("--profiles")) return { code: 0, stderr: "", stdout: JSON.stringify(PROFILES) };
    await held;
    return { code: 0, stderr: "", stdout: JSON.stringify({ ok: false, why: "Nothing legible." }) };
  });
  await service.status();
  const first = service.read("s1", { modelId: "vision-1", source: { kind: "strokes", strokes: [STROKE] } });
  await new Promise((settle) => setTimeout(settle, 10));
  await assert.rejects(service.read("s1", { modelId: "vision-1", source: { kind: "strokes", strokes: [STROKE] } }),
    (error: any) => error.code === "INK_BUSY");
  release();
  const reading = await first;
  assert.deepEqual([reading.ok, reading.why], [false, "Nothing legible."]);
});

test("the external URL config path reaches status and read workers, without secrets or proxies", async () => {
  const external = join(tmpdir(), "external-urls.json");
  const previous = new Map<string, string | undefined>();
  const values: Record<string, string> = {
    SCIENCE_AGENT_EXTERNAL_URLS_PATH: `  ${external}  `,
    SCIENCE_AGENT_INK_MODEL_TOKEN: "leaked-ink-token",
    OPENAI_API_KEY: "sk-provider-secret",
    SCIENCE_AGENT_GATEWAY_TOKEN: "gateway-secret",
    HTTP_PROXY: "http://proxy.invalid:8080",
    HTTPS_PROXY: "http://proxy.invalid:8080",
    ALL_PROXY: "http://proxy.invalid:8080",
  };
  const { calls, run } = worker(() => ({ code: 0, stdout: { kind: "expression", ok: true, text: "$x$" } }));
  const { service } = await fixture(run);
  try {
    for (const [name, value] of Object.entries(values)) {
      previous.set(name, process.env[name]);
      process.env[name] = value;
    }
    assert.equal((await service.status()).available, true);
    await service.read("s1", { modelId: "vision-1", source: { kind: "strokes", strokes: [STROKE] } });
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  assert.equal(calls.length, 2, "status and read each spawn the worker");
  const profilesCall = calls.find((entry) => entry.args.includes("--profiles"))!;
  const readCall = calls.find((entry) => !entry.args.includes("--profiles"))!;
  for (const call of [profilesCall, readCall]) {
    assert.equal(call.env.SCIENCE_AGENT_EXTERNAL_URLS_PATH, external);
    for (const name of ["OPENAI_API_KEY", "SCIENCE_AGENT_GATEWAY_TOKEN", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      assert.equal(call.env[name], undefined, `${name} must not reach the worker`);
    }
    assert.ok(!JSON.stringify(call.env).includes("sk-provider-secret"));
    assert.ok(!JSON.stringify(call.env).includes("leaked-ink-token"));
  }
  assert.equal(profilesCall.env.SCIENCE_AGENT_INK_MODEL_TOKEN, undefined, "the status check gets no token");
  assert.ok(readCall.env.SCIENCE_AGENT_INK_MODEL_TOKEN, "the read uses only its own grant");
});

test("the worker is spawned without a console window of its own", () => {
  const signal = new AbortController().signal;
  assert.deepEqual(workerSpawnOptions({ env: { A: "1" }, signal, timeoutMs: 5 }), {
    env: { A: "1" }, signal, stdio: ["pipe", "pipe", "pipe"], timeout: 5, windowsHide: true,
  });
});

test("the real worker module runs over stdin and stdout with a stand-in library", async (context) => {
  const repository = resolve(import.meta.dirname, "../../../..");
  const candidates = [process.env.SCIENCE_TEST_PYTHON, join(repository, "services/gateway/.venv/bin/python")];
  let python = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!python) {
    try {
      python = resolveMcpPython(process.env, join(repository, ".sciencediscovery-data"));
    } catch {
      context.skip("no gateway Python on this machine");
      return;
    }
  }
  const root = await mkdtemp(join(tmpdir(), "ink-worker-"));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, "stevin_ink"));
  await writeFile(join(root, "stevin_ink", "__init__.py"), [
    "from types import SimpleNamespace",
    "MATHEMATICS = object()",
    "class Model:",
    "    def __init__(self, *, url, key, model, timeout): self.url, self.key, self.model, self.timeout = url, key, model, timeout",
    "async def read_items(model, *, profile, strokes=None, image=None):",
    "    text = f'$n={len(strokes)}$ by {model.model} in {model.timeout:g} s'",
    "    return SimpleNamespace(ok=True, why=None, reading=text, items=[SimpleNamespace(kind='claim', text=text)], ink=SimpleNamespace(kind='expression', png=b'PNG'))",
    "",
  ].join("\n"));
  const gatewaySource = resolve(import.meta.dirname, "../../../gateway/src");
  const previous = process.env.PYTHONPATH;
  process.env.PYTHONPATH = [root, gatewaySource].join(delimiter);
  try {
    const tokens = new RunTokenRegistry();
    const service = new InkService({
      apiOrigin: "http://127.0.0.1:4310",
      python: () => python!,
      run: runWorker,
      stagingRoot: join(root, "staging"),
      store: { getModel: () => VISION, getModelApiToken: () => "k", workspacePath: () => root },
      tokens,
    });
    assert.equal((await service.status()).available, true);
    const reading = await service.read("s1", { items: true, modelId: "vision-1", source: { kind: "strokes", strokes: [STROKE, { ...STROKE, id: "s2" }] } });
    assert.equal(reading.ok, true);
    assert.equal(reading.text, "$n=2$ by provider-vision in 110 s", "the reader's whole budget, not the library's 30 s");
    assert.equal(reading.png, Buffer.from("PNG").toString("base64"));
    assert.deepEqual(reading.items, [{ kind: "claim", text: "$n=2$ by provider-vision in 110 s" }]);
  } finally {
    if (previous === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = previous;
  }
});
