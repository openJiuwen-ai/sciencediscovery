import { test as base, expect } from "./system-fixture.js";
import { createServer } from "node:https";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const run = promisify(execFile);
type Repository = { url: string; commit: string };
type FetchReceipt = { filtered: boolean; wants: string[]; outcome: "served" | "refused" | "disconnected" };
type PartialRepository = Repository & {
  subdirectory: string;
  resource: string;
  resourceOid: string;
  resourceText: string;
  fetches: FetchReceipt[];
  faults: Array<"refused" | "disconnected">;
};
type GitProtocol = {
  ca: string;
  first: Repository;
  second: Repository;
  paged: Repository;
  requests: string[];
  partial: PartialRepository;
  refused: PartialRepository;
  disconnected: PartialRepository;
};
export const test = base.extend<{}, { git: GitProtocol }>({
  git: [async ({ browserName: _browserName }, use) => {
    const directory = await mkdtemp(resolve(tmpdir(), "sd-owned-git-protocol-"));
    const exported = resolve(directory, "exports"), ca = resolve(directory, "owned-cert.pem"), key = resolve(directory, "owned-key.pem");
    await mkdir(resolve(exported, "owned"), { recursive: true });
    await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", ca]);
    const repository = async (name: string, names: string[], resource?: { path: string; text: string }) => {
      const source = resolve(directory, `source-${name}`); await mkdir(source);
      await run("git", ["init", "--initial-branch=main", source]);
      for (const skill of names) {
        const path = resolve(source, skill); await mkdir(path);
        await writeFile(resolve(path, "SKILL.md"), `---\nname: ${skill}\ndescription: Owned ${skill} inspection fixture.\n---\n\n# ${skill}\nUse only owned fixture data.\n`);
        if (resource) {
          await mkdir(resolve(path, "references"));
          await writeFile(resolve(path, resource.path), resource.text);
        }
      }
      await run("git", ["-C", source, "add", "."]);
      await run("git", ["-C", source, "-c", "user.name=Owned fixture", "-c", "user.email=owned@example.invalid", "commit", "-m", "Owned immutable inspection snapshot"]);
      const commit = (await run("git", ["-C", source, "rev-parse", "HEAD"])).stdout.trim();
      const bare = resolve(exported, "owned", `${name}.git`);
      await run("git", ["clone", "--bare", source, bare]);
      return { commit, url: "", name, bare };
    };
    const first = await repository("first", ["owned-first-only"]), second = await repository("second", ["owned-second-only"]);
    const paged = await repository("paged", Array.from({ length: 1005 }, (_, index) => `owned-page-${String(index).padStart(4, "0")}`));
    const resource = "references/calibration.txt";
    const resourceText = "Owned calibration coefficient α = 0.6275.\n";
    const filteredRepository = async (name: string): Promise<PartialRepository & { name: string }> => {
      const subdirectory = `owned-${name}-calibration`;
      const repo = await repository(name, [subdirectory], { path: resource, text: resourceText });
      await run("git", ["-C", repo.bare, "config", "uploadpack.allowFilter", "true"]);
      const resourceOid = (await run("git", ["-C", repo.bare, "rev-parse", `HEAD:${subdirectory}/${resource}`])).stdout.trim();
      return { name, url: repo.url, commit: repo.commit, subdirectory, resource, resourceOid, resourceText, fetches: [], faults: [] };
    };
    const partial = await filteredRepository("partial");
    const refused = await filteredRepository("refused");
    const disconnected = await filteredRepository("disconnected");
    const filteredRepositories = new Map([partial, refused, disconnected].map(repo => [`${repo.name}.git`, repo]));
    const requests: string[] = [], children = new Set<ReturnType<typeof spawn>>();
    const server = createServer({ cert: await readFile(ca), key: await readFile(key) }, async (request, response) => {
      requests.push(`${request.method} ${request.url}`);
      const url = new URL(request.url!, "https://127.0.0.1");
      const filtered = filteredRepositories.get(url.pathname.split("/")[2] ?? "");
      let upload: Buffer | undefined;
      if (filtered && request.method === "POST") {
        const chunks: Buffer[] = [];
        try {
          for await (const chunk of request) chunks.push(chunk);
        } catch {
          response.destroy();
          return;
        }
        upload = Buffer.concat(chunks);
        const packets = upload.toString("utf8");
        const wants = [...packets.matchAll(/want ([0-9a-f]{40,64})(?=\s|$)/g)].map(match => match[1]!);
        if (wants.length) {
          const wantsFilter = packets.includes("filter blob:none");
          const outcome = (wantsFilter ? filtered.faults.shift() : undefined) ?? "served";
          filtered.fetches.push({ filtered: wantsFilter, wants, outcome });
          if (outcome === "disconnected") {
            response.destroy();
            return;
          }
          if (outcome === "refused") {
            const error = "ERR filtering not recognized by server\n";
            response.setHeader("Content-Type", "application/x-git-upload-pack-result");
            response.end(`${(Buffer.byteLength(error) + 4).toString(16).padStart(4, "0")}${error}`);
            return;
          }
        }
      }
      const child = spawn("git", ["http-backend"], { env: { ...process.env, GIT_PROJECT_ROOT: exported, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname, REQUEST_METHOD: request.method!, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: request.headers["content-type"] ?? "", CONTENT_LENGTH: upload ? String(upload.length) : request.headers["content-length"] ?? "", REMOTE_ADDR: "127.0.0.1", ...(filtered ? { GIT_PROTOCOL: String(request.headers["git-protocol"] ?? "") } : {}) }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      children.add(child); let pending = Buffer.alloc(0), headers = false;
      child.stdout.on("data", (chunk: Buffer) => {
        if (headers) { response.write(chunk); return; }
        pending = Buffer.concat([pending, chunk]); const end = pending.indexOf("\r\n\r\n"); if (end < 0) return;
        for (const line of pending.subarray(0, end).toString().split("\r\n")) {
          const at = line.indexOf(":"); const name = line.slice(0, at), value = line.slice(at + 1).trim();
          if (name.toLowerCase() === "status") response.statusCode = Number(value.split(" ")[0]); else response.setHeader(name, value);
        }
        headers = true; response.write(pending.subarray(end + 4)); pending = Buffer.alloc(0);
      });
      child.stderr.resume();
      if (upload) child.stdin.end(upload);
      else request.pipe(child.stdin);
      child.on("close", () => { children.delete(child); if (!headers) { response.statusCode = 502; } response.end(); });
      request.on("error", () => child.kill());
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done)); const port = (server.address() as { port: number }).port;
    for (const repo of [first, second, paged, partial, refused, disconnected]) repo.url = `https://127.0.0.1:${port}/owned/${repo.name}.git`;
    try { await use({ ca, first, second, paged, partial, refused, disconnected, requests }); }
    finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); for (const child of children) { child.kill(); } await rm(directory, { recursive: true, force: true }); }
  }, { scope: "worker", timeout: 180_000 }],
  productEnvironment: [async ({ git }, use) => { await use({ GIT_SSL_CAINFO: git.ca }); }, { scope: "worker" }],
});
export { expect };
