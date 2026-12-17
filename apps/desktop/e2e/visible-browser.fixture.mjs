// An owned Xvfb/openbox browser with native visibility. Playwright's default
// focus emulation deliberately keeps pages visible, including when minimized.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const directory = await mkdtemp(resolve(tmpdir(), "sd-round2-visible-browser-"));
const manager = spawn("openbox", [], { stdio: "ignore" });
const managerExit = once(manager, "exit");
await new Promise(done => setTimeout(done, 250));
const browser = spawn(process.argv[2], ["--remote-debugging-port=0", "--no-sandbox", "--disable-dev-shm-usage", "--ozone-platform=x11", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${directory}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const browserExit = once(browser, "exit");
let output = "", announced = false;
browser.stderr.on("data", bytes => {
  output = (output + bytes).slice(-8000);
  const endpoint = /DevTools listening on (ws:\/\/\S+)/u.exec(output)?.[1];
  if (endpoint && !announced) { announced = true; process.stdout.write(`OWNED_VISIBLE_BROWSER ${endpoint}\n`); }
});
try {
  await Promise.race([
    new Promise(done => { process.stdin.once("data", done); process.stdin.once("end", done); process.once("SIGTERM", done); process.once("SIGINT", done); }),
    browserExit.then(() => { if (!announced) throw new Error(`Owned native browser exited before readiness: ${output}`); }),
  ]);
} finally {
  if (browser.exitCode === null && browser.signalCode === null) browser.kill("SIGTERM");
  await browserExit;
  if (manager.exitCode === null && manager.signalCode === null) manager.kill("SIGTERM");
  await managerExit;
  await rm(directory, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
}
