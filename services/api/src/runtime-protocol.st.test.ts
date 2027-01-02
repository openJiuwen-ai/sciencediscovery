// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { boundPort } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { startRunnerServer } from "@sciencediscovery/runner/server";
import { RunnerClient } from "@sciencediscovery/executor";
import { AcpSpecialistAdapter, ClaudeCodeSpecialistAdapter } from "./specialist-runtime/process-adapters.js";
import { codexAgentFactory } from "./specialist-runtime/agent.js";
import type { SpecialistRuntimeEvent } from "./specialist-runtime/adapter.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap", "model:mock"] });
function fixtureSource(mode: string, owner: string) {
  return `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const mode=${JSON.stringify(mode)},owner=${JSON.stringify(owner)},acp=process.env.SD_ACP_TOKEN!==undefined;
const secret=process.env[acp?'SD_ACP_TOKEN':'ANTHROPIC_API_KEY'];
if(secret!=='owned-runtime-secret' || process.argv.join(' ').includes(secret))process.exit(21);
const marker=path.join(process.env.HOME,'owned-protocol-'+owner+'.json');
fs.writeFileSync(marker+'.tmp',JSON.stringify({owner,home:process.env.HOME}));
fs.renameSync(marker+'.tmp',marker);
process.stderr.write(secret+' must never enter diagnostics\\n');
const delay=ms=>new Promise(done=>setTimeout(done,ms));
const done={summary:'owned healthy decision',tools:[]};
const call={summary:'owned platform dispatch',tools:[{tool:'run_shell',arguments:JSON.stringify({command:"printf 'once\\\\n' >> dispatch.txt"})}]};
const decision=turn=>mode==='bad-batch'?{summary:'invalid whole batch',tools:[...call.tools,{tool:'unknown_platform_tool',arguments:'{}'}]}:mode==='boundary'?done:turn===0?call:done;
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
function padding(bytes){const value={jsonrpc:'2.0',method:'owned/metadata',params:{padding:''}};const room=bytes-Buffer.byteLength(JSON.stringify(value)+'\\n');if(room<0)throw Error('padding');value.params.padding='🙂'.repeat(Math.floor(room/4))+'x'.repeat(room%4);send(value);}
function fault(){if(mode.includes('overflow')){if(acp)padding(2000001);else{const value={structured_output:done,padding:''};const room=200001-JSON.stringify(value).length;value.padding='🙂'.repeat(Math.floor(room/2))+'x'.repeat(room%2);process.stdout.write(JSON.stringify(value));}}else process.stdout.write('{malformed-'+secret+'\\n');}
(async()=>{await delay(60);
if(!acp){let prompt='';for await(const chunk of process.stdin)prompt+=chunk;if(prompt.includes(secret))process.exit(22);
 let turn=0;try{turn=Number(fs.readFileSync(path.join(process.env.HOME,'turn'),'utf8'));}catch{}fs.writeFileSync(path.join(process.env.HOME,'turn'),String(turn+1));
 if(mode==='bad-json'||mode==='overflow'||(mode.startsWith('post-')&&turn>0)){fault();return;}
 const value={session_id:'owned-claude-session',structured_output:decision(turn),padding:''};
 if(mode==='boundary'){const room=200000-JSON.stringify(value).length;value.padding='🙂'.repeat(Math.floor(room/2))+'x'.repeat(room%2);}
 process.stdout.write(JSON.stringify(value));return;
}
let turn=0;const init={jsonrpc:'2.0',id:1,result:{protocolVersion:1}},session={jsonrpc:'2.0',id:2,result:{sessionId:'owned-acp-session'}};
const note=value=>({jsonrpc:'2.0',method:'session/update',params:{sessionId:'owned-acp-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(value)}}}});
const reply=id=>({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}});
for await(const line of readline.createInterface({input:process.stdin})){const message=JSON.parse(line);if(!message.method)continue;
 if(message.method==='initialize'){
  if(mode==='bad-json'||mode==='overflow'){fault();continue;}
  if(mode==='bad-version'){send({...init,id:message.id,result:{protocolVersion:2}});continue;}
  if(mode==='boundary'){const rest=[init,session,note(done),reply(3)].reduce((sum,value)=>sum+Buffer.byteLength(JSON.stringify(value)+'\\n'),0);padding(2000000-rest);}
  send({...init,id:message.id});
 }else if(message.method==='session/new')send({...session,id:message.id,result:mode==='missing-session'?{}:session.result});
 else if(message.method==='session/prompt'){
  if(JSON.stringify(message).includes(secret))process.exit(22);
  if(mode.startsWith('post-')&&turn>0){fault();continue;}
  send(note(decision(turn++)));send(reply(message.id));
 }
}
})().catch(()=>process.exit(23));
`;
}

test("R2-RT-001 real sandboxed Claude and ACP malformed protocols and distinct budgets terminate without platform fallback replay", { timeout: 180_000 }, async context => {
  const root = await mkdtemp(resolve(tmpdir(), "sd-protocol-st-")), workspace = resolve(root, "projects", "owned", "sessions", "owned", "workspace");
  await mkdir(workspace, { recursive: true });
  const token = "owned-protocol-runner", server = await startRunnerServer({ authToken: token, dataDir: root, host: "127.0.0.1", port: 0,
    sandboxProvider: "bubblewrap", bwrapPath: "/usr/bin/bwrap", scientificEnvsEnabled: false, execTimeoutMs: 0, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 100_000_000, npuBrokerEnabled: false });
  context.after(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); await rm(root, { recursive: true, force: true }); });
  const runner = new RunnerClient(`http://127.0.0.1:${boundPort(server)}`, token);
  let dispatches = 0, fallback = 0;
  const owner = basename(root);
  const homes = new Set<string>();
  const scan = async () => {
    for (const entry of await readdir(tmpdir())) if (entry.startsWith("sd-specialist-")) {
      const home = resolve(tmpdir(), entry, "home");
      const marker = await readFile(resolve(home, `owned-protocol-${owner}.json`), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (marker !== undefined && JSON.parse(marker).owner === owner) homes.add(home);
    }
  };
  let scanning: Promise<void> | undefined;
  let scanError: unknown;
  const timer = setInterval(() => {
    scanning ??= scan().catch(error => { scanError = error; }).finally(() => { scanning = undefined; });
  }, 5);
  context.after(async () => { clearInterval(timer); await scanning; });
  const executeShell = async (code: string) => {
    dispatches++;
    return runner.executeShell({ agentId: "main", executionId: randomUUID(), workspaceRoot: workspace, code,
      permissionEpoch: { id: "owned-protocol-epoch", createdAt: new Date().toISOString(), sessionId: "owned-protocol-session", environmentRevisionId: "owned-system-shell", reason: "owned transport ST", mounts: [{ source: "workspace", mode: "read-write" }], networkPolicy: "none", secretRefs: [] } });
  };
  const invoke = async (kind: "claude-code" | "acp", mode: string) => {
    const binary = resolve(root, `${kind}-${mode}.cjs`); await writeFile(binary, fixtureSource(mode, owner)); await chmod(binary, 0o755);
    const observed: SpecialistRuntimeEvent[] = [], adapter = kind === "acp" ? new AcpSpecialistAdapter({ binary }) : new ClaudeCodeSpecialistAdapter({ binary });
    const agent = codexAgentFactory({ runtime: { kind, fallback: true }, adapter, maxTurns: 4, credential: async () => "owned-runtime-secret", onRuntimeEvent: async event => { observed.push(event); },
      fallbackFactory: () => { fallback++; throw new Error("Unexpected native fallback would replay the task"); } })({ config: { baseUrl: "http://unused.invalid", model: "owned-model", dataDir: root },
        workspaceRoot: workspace, sessionId: "owned-protocol-session", enabledConnectorIds: [], executePython: async () => { throw new Error("Python not requested"); }, executeShell });
    const started = Date.now(), deadline = setTimeout(() => agent.abort(), 10_000);
    try { return { value: await agent.execute("Owned transport fixture task"), observed, elapsed: Date.now() - started }; }
    catch (error) { return { error, observed, elapsed: Date.now() - started }; }
    finally { clearTimeout(deadline); }
  };
  for (const kind of ["claude-code", "acp"] as const) {
    const modes = ["bad-json", "bad-batch", "overflow", ...(kind === "acp" ? ["bad-version", "missing-session"] : []), "post-json", "post-overflow"];
    for (const mode of modes) {
      await writeFile(resolve(workspace, "dispatch.txt"), ""); const before = dispatches;
      const result = await invoke(kind, mode);
      assert.ok(result.error instanceof Error, `${kind}/${mode} must fail: ${JSON.stringify(result)}`);
      assert.match(result.error.message, /Invalid|Oversized|Unsupported|stopped after platform dispatch/u,
        `${kind}/${mode}: ${result.error.message}`);
      assert.doesNotMatch(result.error.message + JSON.stringify(result.observed), /owned-runtime-secret/u);
      assert.ok(result.elapsed < 10_000, `${kind}/${mode} must diagnose before task deadline`);
      assert.equal(dispatches - before, mode.startsWith("post-") ? 1 : 0, `${kind}/${mode} no unvalidated batch or fallback dispatch`);
      assert.equal(fallback, 0); assert.equal(result.observed.some(event => event.type === "fallback"), false);
      assert.equal(await readFile(resolve(workspace, "dispatch.txt"), "utf8"), mode.startsWith("post-") ? "once\n" : "");
      const healthy = await invoke(kind, "healthy"); assert.equal(healthy.error, undefined, String(healthy.error)); assert.ok(healthy.value); assert.equal(dispatches - before, mode.startsWith("post-") ? 2 : 1);
    }
    const before = dispatches, boundary = await invoke(kind, "boundary");
    assert.equal(boundary.error, undefined, `${kind} legitimate outer metadata/notification padding at unchanged transport budget: ${String(boundary.error)}`);
    assert.equal(dispatches, before); assert.equal(fallback, 0);
  }
  clearInterval(timer);
  await scanning;
  if (scanError !== undefined) throw scanError;
  assert.ok(homes.size >= 10, "observed actual process-private HOMEs before they were removed");
  for (const home of homes) await assert.rejects(stat(resolve(home, "..")), { code: "ENOENT" });
});
