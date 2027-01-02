// Guard cases derived from the 2026-12-02..03 issue window (#1745..#1828).
//
// Each case pins a contract that the corresponding issue depends on and that
// already holds on this tree, so it can run green today and turn red if a later
// change breaks the contract the fix will build on. The case comments state
// what the issue reports and which half of it is guarded here, because a guard
// that cannot reproduce the reported defect must not be read as coverage of it.
import { boundPort, responseJson } from "../../../test/helpers/st-assertions.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createServer as createTcpServer } from "node:net";
import type { ModelConnectivityTestResult, ModelProfile, RunnerHealth } from "@sciencediscovery/schema";
import { apiFixture, ownedHttp } from "./http.fixture.js";

type StackHealth = { status: string; runner?: RunnerHealth };
const json = async <T>(response: Response) => ({ status: response.status, body: await responseJson<T>(response) });
const unauthorized = (origin: string, path: string) => fetch(origin + path, { signal: AbortSignal.timeout(15_000) });

// #1800 "Fully-lazy model-secret key resolution leaves synchronous ciphertext
// readers unguarded (boot crash for Neo4j users, false credential prompts)".
//
// The reported defect is a boot-time crash that appears once the secret key is
// resolved lazily. It is not reproducible here (the key is resolved during
// store load), so this case guards the invariant the fix must preserve: a
// credential written before a restart is still readable through the synchronous
// reader that the model probe uses, and the API answers health afterwards.
test("R2-ISSUE-1800 a stored model credential stays readable after a restart and is presented to the provider", async context => {
  const fixture = await apiFixture(context);
  const seen: Array<string | undefined> = [];
  const provider = await ownedHttp((request, response) => {
    seen.push(request.headers.authorization);
    request.resume();
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  context.after(provider.close);
  const created = await json<ModelProfile>(await fixture.json("/api/models", {
    name: "Owned restart model", model: "owned-restart", apiToken: "owned-restart-secret", apiVariant: "openai", baseUrl: `${provider.url}/v1`,
  }, "POST"));
  assert.equal(created.status, 201, JSON.stringify(created.body));

  await fixture.stop();
  await fixture.start();

  const listed = await json<ModelProfile[]>(await fixture.request("/api/models"));
  assert.equal(listed.status, 200);
  const restored = listed.body.find(entry => entry.id === created.body.id);
  assert.ok(restored, "the profile written before the restart is still listed");
  assert.equal(JSON.stringify(restored).includes("owned-restart-secret"), false, "the stored token is never echoed back");

  const tested = await json<ModelConnectivityTestResult>(await fixture.json(`/api/models/${created.body.id}/test`, { consent: true }, "POST"));
  assert.equal(tested.status, 200, JSON.stringify(tested.body));
  assert.equal(seen.at(-1), "Bearer owned-restart-secret", "the probe presents the decrypted credential");

  const health = await json<StackHealth>(await fixture.request("/health"));
  assert.equal(health.status, 200);
  assert.equal(health.body.status, "degraded", "the Runner is not part of this fixture, so the stack is not reported healthy");
});

// #1750 "The model test probe is pinned to 10 s and cannot be tuned from the UI;
// failed results are not saved".
//
// Guarded half: the deadline is read at dispatch time, so an operator can bound
// the probe without a rebuild. The UI-side tuning and the persistence of the
// last result are still missing and are not covered here.
test("R2-ISSUE-1750 the model probe honours the configured deadline instead of the 10 s default", async context => {
  const fixture = await apiFixture(context);
  const sockets: Array<import("node:net").Socket> = [];
  const blackhole = createTcpServer(socket => { sockets.push(socket); socket.on("error", () => {}); });
  await new Promise<void>(done => blackhole.listen(0, "127.0.0.1", done));
  context.after(async () => { for (const socket of sockets) { socket.destroy(); } await new Promise<void>(done => blackhole.close(() => done())); });
  const port = boundPort(blackhole);
  const created = await json<ModelProfile>(await fixture.json("/api/models", {
    name: "Owned silent model", model: "owned-silent", apiToken: "owned-silent-token", apiVariant: "openai", baseUrl: `http://127.0.0.1:${port}/v1`,
  }, "POST"));
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const previous = process.env.SCIENCE_AGENT_MODEL_CONNECTIVITY_TIMEOUT_MS;
  process.env.SCIENCE_AGENT_MODEL_CONNECTIVITY_TIMEOUT_MS = "1200";
  context.after(() => {
    if (previous === undefined) delete process.env.SCIENCE_AGENT_MODEL_CONNECTIVITY_TIMEOUT_MS;
    else process.env.SCIENCE_AGENT_MODEL_CONNECTIVITY_TIMEOUT_MS = previous;
  });
  const started = Date.now();
  const tested = await json<ModelConnectivityTestResult>(await fixture.json(`/api/models/${created.body.id}/test`, { consent: true }, "POST"));
  const elapsed = Date.now() - started;
  assert.equal(tested.status, 200, JSON.stringify(tested.body));
  assert.equal(tested.body.ok, false, "a provider that never answers cannot pass the probe");
  assert.ok(elapsed < 8_000, `the probe honoured the configured deadline (elapsed ${elapsed} ms)`);
  assert.ok(sockets.length > 0, "the probe reached the provider before its deadline");
});

// #1815 "Port epoch shift leaves the API pointing at the wrong Runner address,
// reporting RUNNER_UNAVAILABLE while the Runner is healthy".
//
// Guarded half: the API talks to exactly the origin it is configured with, and
// a healthy Runner turns the stack status to "ok". The launcher half (the epoch
// environment exports a Runner port but no Runner URL) is not guarded here,
// because on this tree the API still falls back to :4311.
test("R2-ISSUE-1815 the API consults the configured Runner origin and reports the stack healthy when it answers", async context => {
  const requests: string[] = [];
  const runner = await ownedHttp((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      execution: { ready: true },
      platform: "linux", sandbox: "bubblewrap",
      sandboxNetwork: { allowedHosts: [], enabled: false, revision: "owned" },
      status: "ok",
    }));
  });
  context.after(runner.close);
  const fixture = await apiFixture(context, { runnerToken: "owned-runner-token", runnerUrl: runner.url });
  const health = await json<StackHealth>(await fixture.request("/health"));
  assert.equal(health.status, 200);
  assert.deepEqual(requests.length > 0, true, "the API dialled the configured Runner origin");
  assert.equal(health.body.runner?.execution?.ready, true, JSON.stringify(health.body.runner));
  assert.equal(health.body.status, "ok", "a healthy Runner makes the stack healthy");
});

// #1823 "The desktop has no About/version entry, so packages' appVersion and
// repoCommit have nowhere to be shown".
//
// Guarded half: the unauthenticated health answer stays a two-field liveness
// record. Any About/version surface must read build facts from an authorised
// channel, so this case stops the reconnaissance fields (Runner quotas, sandbox
// allowlist, build identity) from leaking into the anonymous answer while the
// feature is built.
test("R2-ISSUE-1823 the anonymous health answer exposes liveness only", async context => {
  const fixture = await apiFixture(context);
  const anonymous = await json<{ liveness: string; service: string }>(await unauthorized(fixture.origin, "/health"));
  assert.equal(anonymous.status, 200);
  assert.deepEqual(Object.keys(anonymous.body).sort(), ["liveness", "service"]);
  assert.equal(anonymous.body.liveness, "ok");

  const authorized = await json<StackHealth & { build?: unknown }>(await fixture.request("/health"));
  assert.equal(authorized.status, 200);
  assert.equal(typeof authorized.body.build, "undefined", "build identity is not published yet; an About page needs an authorised source");
});
