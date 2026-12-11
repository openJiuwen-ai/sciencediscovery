import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { test as nativeTest, expect } from "./native-fixture.js";

type StackProtocol = { directory: string; release: () => Promise<void>; repair: () => Promise<void>; fail: () => Promise<void>; children: () => Promise<Array<{ pid: number; sandbox?: string; direct?: string; startedAt: number }>> };
export const test = nativeTest.extend<{ ownedStack: StackProtocol; stackBehavior: "hold" | "exit" | "progress-fail" }>({
  stackBehavior: ["hold", { option: true }],
  ownedStack: async ({ product, stackBehavior }, use) => {
    const directory = await mkdtemp(resolve(tmpdir(), "sd-round2-owned-stack-"));
    const reserve = createServer(); await new Promise<void>(done => reserve.listen(0, "127.0.0.1", done));
    const port = (reserve.address() as { port: number }).port; await new Promise<void>(done => reserve.close(() => done()));
    await mkdir(resolve(directory, "scripts"));
    if (stackBehavior !== "hold") await writeFile(resolve(directory, "failure-mode"), stackBehavior);
    const script = `import { createServer, request } from 'node:http';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(resolve(directory, "children.jsonl"))}, JSON.stringify({ pid:process.pid, sandbox:process.env.SCIENCE_AGENT_SANDBOX_PROVIDER, direct:process.env.SCIENCE_AGENT_EVOLVE_UNISOLATED, startedAt:Date.now() })+'\\n');
console.log('Owned actual shell child started');
const mode=existsSync(${JSON.stringify(resolve(directory, "failure-mode"))}) ? readFileSync(${JSON.stringify(resolve(directory, "failure-mode"))},'utf8') : '';
if(mode==='exit'){ console.error('Owned actual cold-start failure before any health listener'); process.exit(23); }
if(mode==='progress-fail'){ console.error('first run: unpacking owned package'); setTimeout(()=>console.error('Starting the control API'),300); setTimeout(()=>console.error('first run: unpacking delayed owned package'),700); const timer=setInterval(()=>{if(existsSync(${JSON.stringify(resolve(directory, "release-failure"))})){clearInterval(timer);console.error('Owned real failure after progress logs');process.exit(29);}},100); }
const server=createServer((input,response)=>{ if(!existsSync(${JSON.stringify(resolve(directory, "release-health"))})){response.writeHead(503,{'content-type':'application/json'});response.end('{"status":"starting"}');return;} const target=new URL(input.url,${JSON.stringify(product.origin)}); const forwarded=request(target,{method:input.method,headers:input.headers},actual=>{response.writeHead(actual.statusCode,actual.headers);actual.pipe(response);});forwarded.on('error',()=>{response.writeHead(502);response.end();});input.pipe(forwarded); });
server.listen(${port},'127.0.0.1');for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>{server.closeAllConnections();server.close(()=>process.exit(0));});
`;
    await writeFile(resolve(directory, "scripts/start-stack.mjs"), script);
    await writeFile(resolve(directory, "endpoints.json"), JSON.stringify({ health: `http://127.0.0.1:${port}/api/health` }));
    try { await use({ directory, release: () => writeFile(resolve(directory, "release-health"), "release actual API health"), repair: async () => { await rm(resolve(directory, "failure-mode"), { force: true }); await writeFile(resolve(directory, "release-health"), "repaired owned stack bootstrap"); }, fail: () => writeFile(resolve(directory, "release-failure"), "fail owned child now"), children: async () => (await readFile(resolve(directory, "children.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) }); }
    finally { await rm(directory, { recursive: true, force: true }); }
  },
  nativeEnvironment: async ({ ownedStack, product, stackBehavior }, use) => {
    const { health } = JSON.parse(await readFile(resolve(ownedStack.directory, "endpoints.json"), "utf8"));
    await use({ SD_SHELL_REPO: ownedStack.directory, SD_SHELL_UI_URL: product.desktop, SD_SHELL_HEALTH_URL: health, SD_SHELL_STARTUP_TIMEOUT_MS: stackBehavior === "progress-fail" ? "60000" : "1500" });
  },
});
export { expect };
