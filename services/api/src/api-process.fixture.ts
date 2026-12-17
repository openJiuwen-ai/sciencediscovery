import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL, fileURLToPath } from "node:url";
import { ownedHttp, round2Config } from "./http.fixture.js";
import type { ServerConfig } from "./http/index.js";

export async function startRound2ApiProcess(root: string, downloadUrl: string, overrides: Partial<ServerConfig> = {},
  pauseReadyContinuationMarker?: string, options: { realMcpTransport?: boolean } = {}) {
  const config = round2Config(root, overrides);
  if (config.port === 0 && process.env.SCIENCE_AGENT_EXECUTOR === "jiuwenswarm") {
    const reservation = await ownedHttp((_request, response) => response.end());
    config.port = Number(new URL(reservation.url).port);
    await reservation.close();
  }
  const source = new URL("./http/index.ts", import.meta.url).href;
  const offline = new URL("./mcp/offline-transport.fixture.ts", import.meta.url).href;
  const dataSource = new URL("../../../packages/data-source/dist/index.js", import.meta.url).href;
  const loader = pathToFileURL(fileURLToPath(new URL("../../../node_modules/tsx/dist/loader.mjs", import.meta.url))).href;
  const pause = pauseReadyContinuationMarker ? `import fs from 'node:fs/promises'; import {syncBuiltinESMExports} from 'node:module';
const originalWrite=fs.writeFile;
fs.writeFile=async function(path,data,...options){
  if(String(path).includes('research-continuations')){let value;try{value=JSON.parse(String(data))}catch{}
    if(value?.state==='ready'){await originalWrite(${JSON.stringify(pauseReadyContinuationMarker)},JSON.stringify(value));await new Promise(()=>{});}}
  return originalWrite.call(this,path,data,...options);
};syncBuiltinESMExports();` : "";
  const script = `import {createApiServer,closeApiServer} from ${JSON.stringify(source)};
import {offlineMcpTransport} from ${JSON.stringify(offline)};
import {proxyFetch} from ${JSON.stringify(dataSource)};
${pause}
const server=createApiServer(${JSON.stringify(config)}, {${options.realMcpTransport ? "" : "mcpTransport:offlineMcpTransport,"}
connectorFetch:(_input,init)=>proxyFetch(${JSON.stringify(downloadUrl)},init),
measureResearchPackageCapacity:async()=>({freeDiskBytes:Infinity,freeMemoryBytes:Infinity})});
server.listen(${config.port},'127.0.0.1',()=>process.send({origin:'http://127.0.0.1:'+server.address().port}));
process.on('SIGTERM',async()=>{await closeApiServer(server);process.exit(0)});`;
  const child = spawn(process.execPath, ["--import", loader, "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
  let output = "";
  child.stdout!.on("data", bytes => { output = (output + bytes).slice(-10000); }); child.stderr!.on("data", bytes => { output = (output + bytes).slice(-10000); });
  const stop = async () => { if (child.exitCode !== null || child.signalCode !== null) { return; } const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; };
  let timer: NodeJS.Timeout | undefined;
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Owned API process startup timeout: ${output}`)), 90000);
      child.once("message", (message: { origin: string }) => resolve(message.origin));
      child.once("error", reject); child.once("exit", code => reject(new Error(`Owned API exited ${code}: ${output}`)));
    });
    return { origin, pid: child.pid, stop, request: (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init, headers: { authorization: `Bearer ${config.authToken}`, ...(init.headers ?? {}) }, signal: init.signal ?? AbortSignal.timeout(15000) }) };
  } catch (error) { await stop(); throw error; } finally { clearTimeout(timer); }
}
