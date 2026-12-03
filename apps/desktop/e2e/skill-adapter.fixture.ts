import { test as base, expect } from "./git-protocol-fixture.js";
import { createServer } from "node:http";

export const test = base.extend<{}, { skillAdapter: { url: string; skills: Map<string, { name: string; skillId: string; enabled: boolean; source: string }>; wire: Array<{ path: string; body: any }>; failNextEnable: boolean; failEnable: boolean } }>({
  skillAdapter: [async ({ browserName: _browserName }, use) => {
    const state = { url: "", skills: new Map<string, { name: string; skillId: string; enabled: boolean; source: string }>(), wire: [] as Array<{ path: string; body: any }>, failNextEnable: false, failEnable: false };
    const server = createServer(async (request, response) => {
      let raw = ""; for await (const chunk of request) raw += chunk;
      const body = raw ? JSON.parse(raw) : undefined, path = request.url!;
      state.wire.push({ path, body }); response.setHeader("content-type", "application/json");
      if (path === "/agent/skills" && request.method === "GET") { response.end(JSON.stringify({ skills: [...state.skills.values()] })); return; }
      if (path === "/agent/skills" && request.method === "POST") {
        const skills = Object.fromEntries(body.skills.map((skill: { id: string }) => { const previous = state.skills.get(skill.id); state.skills.set(skill.id, previous ?? { name: skill.id, skillId: skill.id, enabled: false, source: "sciencediscovery" }); return [skill.id, { name: skill.id }]; }));
        response.end(JSON.stringify({ skills })); return;
      }
      const enabled = path.match(/^\/agent\/skills\/([^/]+)\/enabled$/);
      if (enabled) {
        if ((state.failNextEnable || state.failEnable) && body.enabled) { state.failNextEnable = false; response.writeHead(503); response.end('{"error":"owned enable unavailable"}'); return; }
        const name = decodeURIComponent(enabled[1]!); const skill = [...state.skills.values()].find(row => row.name === name);
        if (!skill) { response.writeHead(404); response.end('{"error":"owned skill missing"}'); return; }
        skill.enabled = body.enabled; response.end(JSON.stringify(skill)); return;
      }
      response.end(JSON.stringify(path === "/agent/info" ? { ready: true, runtimeReady: true, tools: [], skills: [] } : {}));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done)); state.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try { await use(state); } finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  }, { scope: "worker" }],
  productEnvironment: [async ({ git, skillAdapter }, use) => { await use({ GIT_SSL_CAINFO: git.ca, SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: skillAdapter.url }); }, { scope: "worker" }],
});
export { expect };
