import { createServer, request, type Server } from "node:http";
import { test as nativeTest, expect } from "./native-fixture.js";

type UiGate = { origin: string; statuses: number[]; start: (status: number, closeAfterProbe?: boolean) => Promise<void>; stop: () => Promise<void> };
export const test = nativeTest.extend<{ uiGate: UiGate }>({
  uiGate: async ({ product }, use) => {
    const reserve = createServer(); await new Promise<void>(done => reserve.listen(0, "127.0.0.1", done));
    const port = (reserve.address() as { port: number }).port; await new Promise<void>(done => reserve.close(() => done()));
    let server: Server | undefined; const statuses: number[] = [];
    const stop = async () => { if (server) { server.closeAllConnections(); await new Promise<void>(done => server!.close(() => done())); server = undefined; } };
    const start = async (status: number, closeAfterProbe = false) => {
      await stop(); let probe = true;
      server = createServer((incoming, response) => {
        if (probe && incoming.url === "/") { probe = false; statuses.push(status); response.writeHead(status, { "content-type": "text/plain" }); response.end("Owned bound UI origin probe"); if (closeAfterProbe) response.once("finish", () => { void stop(); }); return; }
        const forwarded = request(new URL(incoming.url!, product.desktop), { method: incoming.method, headers: incoming.headers }, actual => { response.writeHead(actual.statusCode!, actual.headers); actual.pipe(response); });
        forwarded.on("error", () => { response.writeHead(502); response.end(); }); incoming.pipe(forwarded);
      });
      await new Promise<void>(done => server!.listen(port, "127.0.0.1", done));
    };
    try { await use({ origin: `http://127.0.0.1:${port}`, statuses, start, stop }); } finally { await stop(); }
  },
  nativeEnvironment: async ({ uiGate }, use) => { await use({ SD_SHELL_UI_URL: uiGate.origin }); },
});
export { expect };
