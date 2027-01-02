/** Real public settings -> HTTP API -> independent Python research process.
 * Uses an owned loopback model and disposable data; no public model traffic.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "tier:l2", "model:mock", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { apiFixture, ownedHttp } from "./http.fixture.js";

type ResearchView = { research: { id: string; status: string; settings: Record<string, unknown>; template: { id: string } } };
const repo = fileURLToPath(new URL("../../../", import.meta.url));

test("R2-SAPI-001 rejected settings preserve the old actual Python research snapshot and accepted writes reach the next research", { timeout: 240_000 }, async context => {
  const python = process.env.SCIENCE_ST_EVOLVE_PYTHON ?? resolve(repo, "services/evolve/.venv/bin/python");
  if (!process.env.SCIENCE_ST_EVOLVE_PYTHON) {
    await promisify(execFile)("uv", ["sync", "--project", "services/evolve", "--locked"], {
      cwd: repo, env: { ...process.env, UV_PROJECT_ENVIRONMENT: resolve(repo, "services/evolve/.venv") }, timeout: 180_000,
    });
  }
  const root = await mkdtemp(resolve(tmpdir(), "owned-idea-settings-"));
  const internal = "owned-idea-settings-sidecar";
  let origin = "", log = "";
  const sidecar = spawn(python, ["-m", "uvicorn", "sciencediscovery_evolve.server:app", "--host", "127.0.0.1", "--port", "0"], {
    cwd: repo, env: { ...process.env, PYTHONPATH: resolve(repo, "services/evolve/src"), SCIENCE_AGENT_DATA_DIR: resolve(root, "data"), SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: internal,
      HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", http_proxy: "", https_proxy: "", all_proxy: "", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [sidecar.stdout, sidecar.stderr]) stream.on("data", chunk => {
    log += String(chunk); origin ||= String(chunk).match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? "";
  });
  const until = async <T>(read: () => Promise<T | undefined>, timeout = 30_000): Promise<T> => {
    const end = Date.now() + timeout;
    while (true) {
      if (sidecar.exitCode !== null) throw new Error(log);
      const value = await read(); if (value !== undefined) return value;
      if (Date.now() >= end) throw new Error("Owned research outcome timeout: " + log.slice(-2000));
      await new Promise(done => setTimeout(done, 30));
    }
  };
  context.after(async () => {
    const closed = new Promise<void>(done => sidecar.once("exit", () => done())); sidecar.kill("SIGTERM");
    await Promise.race([closed, new Promise(done => setTimeout(done, 5000))]);
    if (sidecar.exitCode === null) { sidecar.kill("SIGKILL"); await closed; }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await until(async () => origin || undefined, 90_000);

  const requests: Array<{ release: () => void }> = [];
  const model = await ownedHttp(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as { stream?: boolean; messages: Array<{ content: string }> };
    await new Promise<void>(release => requests.push({ release }));
    const input = JSON.parse(body.messages.at(-1)!.content) as { selectedParentIds?: string[] };
    const content = JSON.stringify(input.selectedParentIds
      ? { candidates: [{ parentId: input.selectedParentIds[0], direction: "Owned bounded direction", hypothesis: "Owned hypothesis for a settings snapshot" }], reason: "One owned direction" }
      : { text: "Owned bounded assessment", score: 6, strengths: [], failureModes: [], uncertainties: [], evidenceGaps: [], recommendedNextMoves: [], constraintFlags: [], confidence: .5 });
    if (!body.stream) { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })); return; }
    response.setHeader("content-type", "text/event-stream");
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\ndata: [DONE]\n\n`);
  });
  context.after(async () => { for (const request of requests) { request.release(); } await model.close(); });
  const reservation = createServer(); await new Promise<void>(done => reservation.listen(0, "127.0.0.1", done));
  const port = (reservation.address() as { port: number }).port; await new Promise<void>(done => reservation.close(() => done()));
  const api = await apiFixture(context, { port, evolve: { url: origin, internalToken: internal } });
  const profile = await api.json("/api/models", { name: "Owned settings model", model: "owned-settings-model", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-model-only", baseUrl: model.url + "/v1", proxyPolicy: "none" }, "POST");
  assert.equal(profile.status, 201); const modelId = (await profile.json() as { id: string }).id;
  const projectResponse = await api.json("/api/projects", { name: "Actual research settings" }, "POST"); assert.equal(projectResponse.status, 201);
  const project = await projectResponse.json() as { id: string };
  const readSnapshot = async (templateId: string, explorationIntensity: string, maxRounds: number) => {
    const response = await api.json(`/api/projects/${project.id}/sessions`, { title: "Settings " + explorationIntensity, modelId }, "POST"); assert.equal(response.status, 201);
    const session = await response.json() as { id: string };
    const path = `/api/sessions/${session.id}/idea-tree/research`;
    const before = requests.length;
    const created = await api.json(path, { operation: "create", content: "Compare an owned bounded scientific direction" }, "POST"); assert.equal(created.status, 200, await created.clone().text());
    const view = await created.json() as ResearchView;
    assert.equal(view.research.template.id, templateId); assert.equal(view.research.settings.templateId, templateId);
    assert.equal(view.research.settings.explorationIntensity, explorationIntensity); assert.equal(view.research.settings.maxRounds, maxRounds, "the actual Python engine applied the selected intensity");
    const persisted = JSON.parse(await readFile(resolve(root, "data/idea-research", project.id, session.id, view.research.id + ".json"), "utf8")) as ResearchView["research"];
    assert.equal(persisted.template.id, templateId); assert.equal(persisted.settings.explorationIntensity, explorationIntensity);
    await until(async () => requests.length > before ? true : undefined);
    const ended = await api.json(path, { operation: "end", researchId: view.research.id }, "POST"); assert.equal(ended.status, 200);
    for (const pending of requests.slice(before)) pending.release();
    await until(async () => {
      const result = await api.json(path, { operation: "get", researchId: view.research.id }, "POST"); assert.equal(result.status, 200);
      const current = await result.json() as ResearchView; return current.research.status === "ended" ? current : undefined;
    });
    return { path, view };
  };
  assert.equal((await api.json("/api/settings/idea-tree", { templateId: "water-treatment-materials/v1", explorationIntensity: "quick" })).status, 200);
  for (const invalid of [{ templateId: "owned-unsupported-template" }, { explorationIntensity: "owned-unsupported-intensity" }]) assert.equal((await api.json("/api/settings/idea-tree", invalid)).status, 400);
  const previous = await readSnapshot("water-treatment-materials/v1", "quick", 2);
  assert.equal((await api.json("/api/settings/idea-tree", { templateId: "scientific-hypothesis-general/v1", explorationIntensity: "deep" })).status, 200);
  await readSnapshot("scientific-hypothesis-general/v1", "deep", 6);
  const old = await api.json(previous.path, { operation: "get", researchId: previous.view.research.id }, "POST"); assert.equal(old.status, 200);
  const frozen = await old.json() as ResearchView; assert.equal(frozen.research.template.id, "water-treatment-materials/v1"); assert.equal(frozen.research.settings.explorationIntensity, "quick");
});
