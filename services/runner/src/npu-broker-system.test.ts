// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { NpuJob } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { executionOwner, observe, runnerProcess, runnerSignatureHeaders, runnerToken } from "../../../test/helpers/runner-process.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock"] });

// Only host-broker lifecycle is under test. No synthetic device result is called NPU hardware proof.
async function broker(t: TestContext, script: string, maximum = 8192, environment: NodeJS.ProcessEnv = {}) {
  const runner = await runnerProcess(t, {}, undefined, async root => {
    const program = resolve(root, "owned-workload.py");
    const registry = resolve(root, "workloads.json");
    await writeFile(program, script);
    await writeFile(registry, JSON.stringify({ workloads: [{ id: "owned.host.lifecycle", label: "Owned host lifecycle",
      description: "Harmless real OS process for lifecycle verification, no hardware inference", phase: "builtin",
      command: { program: "/usr/bin/python3", args: [program, "${workspaceRoot}", "${input:configPath}"] } }] }));
    return { npuBrokerEnabled: true, npuWorkloadConfigPath: registry, maxOutputBytes: maximum };
  }, environment);
  let sequence = 0;
  const submit = async (name: string, input: unknown) => {
    const filename = `request-${++sequence}.json`;
    await writeFile(resolve(runner.workspace, filename), JSON.stringify(input));
    const response = await runner.request("/npu/jobs", "POST", { jobId: name, sessionId: executionOwner.sessionId,
      workloadId: "owned.host.lifecycle", workspaceRoot: runner.workspace, inputs: { configPath: filename } });
    return { response, job: await response.json() as NpuJob };
  };
  const get = async (id: string) => await (await runner.request(`/npu/jobs/${id}?session_id=${executionOwner.sessionId}`)).json() as NpuJob;
  const terminal = (id: string) => observe(() => get(id), job => !["queued", "running"].includes(job.state), `host job ${id} terminal`);
  runner.beforeStop.push(async () => {
    const jobs = await (await runner.request(`/npu/jobs?session_id=${executionOwner.sessionId}`)).json() as NpuJob[];
    for (const job of jobs) if (["queued", "running"].includes(job.state)) {
      await runner.request(`/npu/jobs/${job.id}/cancel`, "POST", { sessionId: executionOwner.sessionId });
      await terminal(job.id);
    }
  });
  return { ...runner, submitJob: submit, getJob: get, jobTerminal: terminal };
}
const preamble = `import json,os,pathlib,sys,time,signal
root=pathlib.Path(sys.argv[1]); request=json.load(open(sys.argv[2]))
`;

test("R2C-RUN-016 queued host-broker cancellation never starts its configured process", { timeout: 90_000 }, async t => {
  const runner = await broker(t, preamble + `
(root/(request['name']+'.started')).write_text('started')
while request.get('wait') and not (root/'release').exists(): time.sleep(.02)
(root/(request['name']+'.done')).write_text('done')
`);
  assert.equal((await runner.submitJob("blocking", { name: "blocking", wait: true })).response.status, 201);
  await observe(() => runner.getJob("blocking"), job => job.state === "running", "first actual host process running");
  assert.equal((await runner.submitJob("queued", { name: "queued" })).response.status, 201);
  assert.equal((await runner.getJob("queued")).state, "queued");
  assert.equal((await runner.request(`/npu/jobs/queued/cancel`, "POST", { sessionId: executionOwner.sessionId })).status, 200);
  assert.equal((await runner.jobTerminal("queued")).state, "cancelled");
  await writeFile(resolve(runner.workspace, "release"), "");
  assert.equal((await runner.jobTerminal("blocking")).state, "succeeded");
  assert.equal((await runner.submitJob("after", { name: "after" })).response.status, 201);
  assert.equal((await runner.jobTerminal("after")).state, "succeeded");
  await assert.rejects(stat(resolve(runner.workspace, "queued.started")), { code: "ENOENT" });
  await assert.rejects(stat(resolve(runner.workspace, "queued.done")), { code: "ENOENT" });
});

test("R2C-RUN-017 broker joins a TERM-resistant process group before reusing its queue", { timeout: 90_000 }, async t => {
  const runner = await broker(t, preamble + `
if request.get('stubborn'):
 signal.signal(signal.SIGTERM, signal.SIG_IGN)
 child=os.fork()
 if child==0:
  time.sleep(5); (root/'late-write').write_text('unsafe'); os._exit(0)
 (root/'group.pid').write_text(str(os.getpid()))
 while True: time.sleep(.05)
(root/'after').write_text('safe')
`);
  t.after(async () => { const pid = Number(await readFile(resolve(runner.workspace, "group.pid"), "utf8").catch(() => "0")); if (pid) try { process.kill(-pid, "SIGKILL"); } catch {} });
  await runner.submitJob("stubborn", { stubborn: true });
  await observe(async () => stat(resolve(runner.workspace, "group.pid")).then(() => true).catch(() => false), Boolean, "TERM handler installed");
  await runner.submitJob("next", {});
  const started = Date.now();
  await runner.request("/npu/jobs/stubborn/cancel", "POST", { sessionId: executionOwner.sessionId });
  const final = await runner.jobTerminal("stubborn");
  assert.equal(final.state, "cancelled");
  assert.ok(Date.now() - started >= 1900, "real TERM grace elapsed before SIGKILL");
  assert.equal((await runner.jobTerminal("next")).state, "succeeded");
  await new Promise(done => setTimeout(done, 3200));
  await assert.rejects(stat(resolve(runner.workspace, "late-write")), { code: "ENOENT" });
  assert.equal(await readFile(resolve(runner.workspace, "after"), "utf8"), "safe");
});

test("R2C-RUN-018 restart cannot admit a replacement while a previous broker writer is unverified", { timeout: 90_000 }, async t => {
  const runner = await broker(t, preamble + `
(root/'writer.pid').write_text(str(os.getpid()))
while not (root/'release').exists(): time.sleep(.02)
(root/'old-writer').write_text('old')
`);
  let pid = 0;
  t.after(() => { if (pid) try { process.kill(-pid, "SIGKILL"); } catch {} });
  await runner.submitJob("orphan", {});
  pid = await observe(async () => Number(await readFile(resolve(runner.workspace, "writer.pid"), "utf8").catch(() => "0")), value => value > 0, "real host writer starts");
  await runner.stop("SIGKILL");
  process.kill(pid, 0); // Broker children are host processes, so the Runner crash alone did not join it.
  const restarted = await runnerProcess(t, { npuBrokerEnabled: true, npuWorkloadConfigPath: resolve(runner.root, "workloads.json") }, runner.root);
  const record = await (await restarted.request(`/npu/jobs/orphan?session_id=${executionOwner.sessionId}`)).json() as NpuJob;
  assert.equal(record.state, "interrupted");
  await writeFile(resolve(runner.workspace, "next.json"), "{}");
  const replacement = await restarted.request("/npu/jobs", "POST", { jobId: "replacement", sessionId: executionOwner.sessionId,
    workloadId: "owned.host.lifecycle", workspaceRoot: runner.workspace, inputs: { configPath: "next.json" } });
  const replacementBody = await replacement.text();
  assert.ok(replacement.status >= 400, `replacement admitted while PID ${pid} survives: ${replacementBody}`);
  assert.match(replacementBody, /NPU_BROKER_PROCESSES_UNCONFIRMED/u);
  assert.match(replacementBody, /POST \/npu\/jobs\/fence\/clear/u);
  assert.match(replacementBody, /jobs\.json/u);
  const catalogPath = resolve(runner.root, "npu-jobs", "jobs.json");
  for (const confirmation of [undefined, {}, { confirmed: false }, null, { confirmed: "true" }]) {
    const refused = confirmation === undefined
      ? await fetch(restarted.origin + "/npu/jobs/fence/clear", { method: "POST",
        headers: { authorization: `Bearer ${runnerToken}`, ...runnerSignatureHeaders(runnerToken, ""), connection: "close" } })
      : await restarted.request("/npu/jobs/fence/clear", "POST", confirmation);
    assert.equal(refused.status, 400, await refused.clone().text());
    assert.equal(JSON.parse(await readFile(catalogPath, "utf8")).unverifiedProcesses, true,
      "a request without explicit operator confirmation must retain the persisted fence");
  }
  // Operator verifies and stops the orphan host process, then clears the fence.
  try { process.kill(-pid, "SIGKILL"); } catch {}
  pid = 0;
  const cleared = await restarted.request("/npu/jobs/fence/clear", "POST", { confirmed: true });
  assert.equal(cleared.status, 200, await cleared.clone().text());
  assert.deepEqual(await cleared.json(), {
    cleared: true,
    unverifiedProcesses: false,
    catalogPath: resolve(runner.root, "npu-jobs", "jobs.json"),
  });
  // Read before another submit can rewrite the catalog from the in-memory flag.
  assert.equal(Object.hasOwn(JSON.parse(await readFile(catalogPath, "utf8")), "unverifiedProcesses"), false,
    "clearing the fence must persist immediately, before any later job writes");
  await writeFile(resolve(runner.workspace, "release"), "done");
  const admitted = await restarted.request("/npu/jobs", "POST", {
    jobId: "after-clear",
    sessionId: executionOwner.sessionId,
    workloadId: "owned.host.lifecycle",
    workspaceRoot: runner.workspace,
    inputs: { configPath: "next.json" },
  });
  assert.equal(admitted.status, 201, await admitted.clone().text());
  const settled = await observe(
    async () => await (await restarted.request(`/npu/jobs/after-clear?session_id=${executionOwner.sessionId}`)).json() as NpuJob,
    job => !["queued", "running"].includes(job.state),
    "NPU job after fence clear settles",
  );
  assert.equal(settled.state, "succeeded");
});

test("R2C-RUN-019 real host workload receives permitted CANN variables and private HOME without credentials", { timeout: 90_000 }, async t => {
  const runner = await broker(t, preamble + `(root/'environment.json').write_text(json.dumps(dict(os.environ)))`, 8192,
    { ASCEND_HOME_PATH: "/owned/cann", ASCEND_TEST_TOKEN: "must-not-leak", OPENAI_API_KEY: "must-not-leak", UNRELATED_HOST_DATA: "must-not-leak", HOME: "/must-not-be-home" });
  await runner.submitJob("environment", {});
  assert.equal((await runner.jobTerminal("environment")).state, "succeeded");
  const environment = JSON.parse(await readFile(resolve(runner.workspace, "environment.json"), "utf8"));
  assert.equal(environment.ASCEND_HOME_PATH, "/owned/cann");
  assert.equal(environment.HOME, resolve(runner.workspace, ".npu-home"));
  assert.equal(environment.SCIENCE_AGENT_NPU_BROKER_MODE, "1");
  for (const name of ["ASCEND_TEST_TOKEN", "OPENAI_API_KEY", "UNRELATED_HOST_DATA"]) assert.equal(environment[name], undefined);
  assert.ok(!JSON.stringify(environment).includes("must-not-leak"));
});

test("R2C-RUN-020 result manifest retains only existing contained unique artifact paths", { timeout: 90_000 }, async t => {
  const runner = await broker(t, preamble + `
(root/'valid.txt').write_text('artifact')
(root/'escape').symlink_to('/etc/passwd')
(root/'artifact_manifest.txt').write_text('valid.txt\\nvalid.txt\\nmissing.txt\\n/etc/passwd\\nescape\\n../outside\\n')
`);
  await runner.submitJob("manifest", {});
  assert.equal((await runner.jobTerminal("manifest")).state, "succeeded");
  const result = (await (await runner.request(`/npu/jobs/manifest/result?session_id=${executionOwner.sessionId}`)).json() as { job: NpuJob }).job;
  assert.deepEqual(result.createdFiles, ["valid.txt"]);
  assert.equal(await readFile(resolve(runner.workspace, "valid.txt"), "utf8"), "artifact");
});

test("R2C-RUN-021 noisy real host process completes with bounded persisted JSON logs", { timeout: 90_000 }, async t => {
  const runner = await broker(t, preamble + `
for _ in range(200):
 print('训练🙂'*40,flush=True); print('错误🙂'*40,file=sys.stderr,flush=True)
(root/'done').write_text('completed')
`, 2048);
  await runner.submitJob("noisy", {});
  const final = await runner.jobTerminal("noisy");
  assert.equal(final.state, "succeeded");
  assert.equal(final.logs.truncated, true);
  assert.ok(Buffer.byteLength(final.logs.stdout) + Buffer.byteLength(final.logs.stderr) <= 2048);
  assert.ok(!(final.logs.stdout + final.logs.stderr).includes("\uFFFD"));
  const catalog = JSON.parse(await readFile(resolve(runner.root, "npu-jobs", "jobs.json"), "utf8"));
  assert.equal(catalog.jobs[0].state, "succeeded");
  assert.deepEqual(catalog.jobs[0].logs, final.logs);
  assert.equal(await readFile(resolve(runner.workspace, "done"), "utf8"), "completed");
});
