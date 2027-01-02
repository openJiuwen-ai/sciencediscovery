#!/usr/bin/env node
// Release gate for the four public single-binary entry points. All temporary
// state lives beside the artifact so large payload extraction never uses /tmp.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SEA_CRASH_PATTERN = /SIGABRT|v8::ToLocalChecked|ToLocalChecked MaybeLocal|Aborted(?: \(core dumped\))?/i;
const USAGE = `Usage: smoke-binary.mjs --binary <file> [--timeout-ms <milliseconds>] [--keep-work]
`;

function parseArguments(argv) {
  const options = { keepWork: false, timeoutMs: 10 * 60 * 1000 };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${argument} requires a value`);
      index += 1;
      return next;
    };
    switch (argument) {
      case "--binary": options.binary = resolve(value()); break;
      case "--keep-work": options.keepWork = true; break;
      case "--timeout-ms": options.timeoutMs = Number(value()); break;
      case "-h": case "--help": process.stdout.write(USAGE); process.exit(0); break;
      default: throw new Error(`Unknown argument: ${argument}\n\n${USAGE}`);
    }
  }
  if (!options.binary) throw new Error(USAGE);
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error("--timeout-ms must be a positive integer");
  }
  return options;
}

export function assertNoSeaCrash(output, entryPoint) {
  const match = output.match(SEA_CRASH_PATTERN);
  if (match) throw new Error(`${entryPoint} emitted SEA crash signal: ${match[0]}`);
}

function firstMatchingLine(output, pattern) {
  return output.split(/\r?\n/).find((line) => pattern.test(line))?.trim();
}

async function runCommand(binary, args, context) {
  try {
    const result = await execFileAsync(binary, args, {
      cwd: context.cwd,
      env: context.env,
      maxBuffer: 64 * 1024 * 1024,
    });
    const output = `${result.stdout}${result.stderr}`;
    assertNoSeaCrash(output, args[0]);
    return { ...result, output };
  } catch (error) {
    const stdout = typeof error?.stdout === "string" ? error.stdout : "";
    const stderr = typeof error?.stderr === "string" ? error.stderr : "";
    const output = `${stdout}${stderr}`;
    assertNoSeaCrash(output, args[0]);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${args[0]} failed: ${detail}${output ? `\n${output}` : ""}`);
  }
}

async function availablePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : undefined;
      server.close((error) => {
        if (error) reject(error);
        else if (port === undefined) reject(new Error("Could not allocate a smoke-test port."));
        else resolvePort(port);
      });
    });
  });
}

async function availablePorts(count) {
  const ports = new Set();
  while (ports.size < count) ports.add(await availablePort());
  return [...ports];
}

const delay = (milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));

async function stopProcess(child, outcomePromise) {
  child.kill("SIGTERM");
  const graceful = await Promise.race([
    outcomePromise,
    delay(20_000).then(() => undefined),
  ]);
  if (graceful) return graceful;
  child.kill("SIGKILL");
  return await outcomePromise;
}

async function runServe(binary, context, timeoutMs, verifyPersisted, manifest) {
  const [port, runnerPort, gatewayPort, memoryPort] = await availablePorts(4);
  const memoryToken = randomBytes(32).toString("hex");
  const args = [
    "serve",
    "--data-dir", join(context.cwd, "data"),
    "--port", String(port),
    "--runner-port", String(runnerPort),
    "--gateway-port", String(gatewayPort),
    "--no-scientific-envs",
    "--skip-sandbox-check",
  ];
  const child = spawn(binary, args, {
    cwd: context.cwd,
    env: {
      ...context.env,
      SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "1",
      SCIENCE_AGENT_MEMORY_GRAPH_URL: "",
      SCIENCE_AGENT_MEMORY_GRAPH_PORT: String(memoryPort),
      SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN: memoryToken,
      SCIENCE_AGENT_MEMORY_GRAPH_BACKEND: "local",
      SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR: join(context.cwd, "data", "memory-graph"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let outcome;
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });
  const outcomePromise = new Promise((resolveOutcome) => {
    child.once("error", (error) => resolveOutcome({ code: 127, error, signal: null }));
    child.once("exit", (code, signal) => resolveOutcome({ code, signal }));
  }).then((result) => {
    outcome = result;
    return result;
  });

  const deadline = Date.now() + timeoutMs;
  let healthStatus;
  try {
    while (Date.now() < deadline) {
      assertNoSeaCrash(output, "serve");
      if (outcome) {
        const detail = outcome.error?.message ?? (outcome.signal ? `signal ${outcome.signal}` : `status ${outcome.code}`);
        throw new Error(`serve exited before readiness (${detail}).\n${output}`);
      }
      if (output.includes("ScienceDiscovery Desktop client is available at")) {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/health`, {
            signal: AbortSignal.timeout(2_000),
          });
          healthStatus = response.status;
          if (response.ok) break;
        } catch {
          // The banner and socket can become visible a few milliseconds apart.
        }
      }
      await delay(250);
    }
    if (healthStatus === undefined || healthStatus < 200 || healthStatus >= 300) {
      throw new Error(`serve did not become ready within ${timeoutMs} ms.\n${output}`);
    }
    if (manifest.agentBackend === "hyperbot") {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { authorization: `Bearer ${context.env.SCIENCE_AGENT_AUTH_TOKEN}` },
        signal: AbortSignal.timeout(5_000),
      });
      const executorHealth = response.ok ? await response.json() : undefined;
      if (executorHealth?.agentExecutor !== "hyperbot") {
        throw new Error("Hyperbot binary did not start with the packaged executor.");
      }
      // The control API can start even when the bundled service fails. A
      // successful UI health check alone cannot verify the shipped executor.
      if (manifest.hyperbot?.home && (executorHealth.hyperbotConfigured !== true
        || !/^Bundled Hyperbot is ready at http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/m.test(output))) {
        throw new Error("Bundled Hyperbot did not become ready through the packaged serve entry point.");
      }
    }
    const memoryUrl = `http://127.0.0.1:${memoryPort}`;
    const headers = { authorization: `Bearer ${memoryToken}`, "content-type": "application/json" };
    const health = await fetch(`${memoryUrl}/health`, { signal: AbortSignal.timeout(5000) });
    if (!health.ok || (await health.json()).backend !== "local") throw new Error("Bundled memory graph is not healthy");
    const unauthorized = await fetch(`${memoryUrl}/subgraph?session_id=binary-smoke`, { signal: AbortSignal.timeout(5000) });
    if (unauthorized.status !== 401) throw new Error("Memory graph must require its internal token");
    if (verifyPersisted) {
      const restored = await fetch(`${memoryUrl}/subgraph?session_id=binary-smoke`, { headers, signal: AbortSignal.timeout(5000) });
      if (!restored.ok || !(await restored.json()).nodes?.some(node => node.id === "binary-smoke-goal")) {
        throw new Error("Memory graph did not restore the previous launch's goal");
      }
    }
    const written = await fetch(`${memoryUrl}/observe/session-first-message`, {
      method: "POST", headers, signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ session_id: "binary-smoke", goal_id: "binary-smoke-goal",
        core_objective: "Verify packaged memory", created_at: new Date().toISOString() }),
    });
    if (!written.ok) throw new Error(`Memory graph write failed: ${written.status}`);
    const graphResponse = await fetch(`${memoryUrl}/subgraph?session_id=binary-smoke`, { headers, signal: AbortSignal.timeout(5000) });
    const graph = await graphResponse.json();
    if (!graphResponse.ok || !graph.nodes?.length) throw new Error("Memory graph query lost the written goal");
    const persisted = await readFile(join(context.cwd, "data", "memory-graph", "nodes.jsonl"), "utf8");
    if (!persisted.includes("binary-smoke-goal")) throw new Error("Memory graph was not persisted in the application data directory");
    const stopped = await stopProcess(child, outcomePromise);
    let sidecarAlive = false;
    try { sidecarAlive = (await fetch(`${memoryUrl}/health`, { signal: AbortSignal.timeout(1000) })).ok; } catch {}
    if (sidecarAlive) throw new Error("Memory graph outlived the launcher");
    assertNoSeaCrash(output, "serve");
    if (stopped.code !== 0 || stopped.signal) {
      throw new Error(
        `serve did not stop cleanly after SIGTERM (${stopped.signal ? `signal ${stopped.signal}` : `status ${stopped.code}`}).\n${output}`,
      );
    }
    return {
      healthStatus,
      readyLine: firstMatchingLine(output, /ScienceDiscovery Desktop client is available at/) ?? "ready banner observed",
    };
  } catch (error) {
    if (!outcome) await stopProcess(child, outcomePromise);
    throw error;
  }
}

export async function smokeBinary(options) {
  await access(options.binary);
  const parent = dirname(options.binary);
  const smokeRoot = await mkdtemp(join(parent, `.smoke-${basename(options.binary)}-`));
  const context = {
    cwd: smokeRoot,
    env: {
      ...process.env,
      SCIENCE_DISCOVERY_PAYLOAD_CACHE_DIR: join(smokeRoot, "payload-cache"),
    },
  };
  try {
    await mkdir(context.env.SCIENCE_DISCOVERY_PAYLOAD_CACHE_DIR, { recursive: true });
    const help = await runCommand(options.binary, ["help"], context);
    const helpLine = firstMatchingLine(help.stdout, /^Usage: ScienceDiscovery/);
    if (!helpLine) throw new Error("help did not print the ScienceDiscovery usage line.");
    process.stdout.write(`PASS help exit=0: ${helpLine}\n`);

    const version = await runCommand(options.binary, ["version"], context);
    const versionLine = firstMatchingLine(version.stdout, /^ScienceDiscovery .+ \(linux-/);
    if (!versionLine || !/^\s*node\s+v\d+/m.test(version.stdout)) {
      throw new Error("version did not print the release and bundled Node versions.");
    }
    process.stdout.write(`PASS version exit=0: ${versionLine}\n`);

    const extractDirectory = join(smokeRoot, "extract");
    const extract = await runCommand(options.binary, ["extract", "--to", extractDirectory], context);
    const manifest = JSON.parse(await readFile(join(extractDirectory, "manifest.json"), "utf8"));
    if (manifest.agentBackend === "hyperbot") {
      if (manifest.jiuwenswarm) throw new Error("Hyperbot payload advertises embedded JiuwenSwarm.");
      for (const name of ["jiuwenswarm", "adapter"]) {
        const exists = await access(join(extractDirectory, name)).then(() => true, (error) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        });
        if (exists) throw new Error(`Hyperbot payload contains ${name}.`);
      }
      await access(join(extractDirectory, "app", "config", "hyperbot", "profile.json"));
      const bundledHome = manifest.hyperbot?.home
        ? join(extractDirectory, manifest.hyperbot.home)
        : join(extractDirectory, "hyperbot");
      const bundledRuntime = await access(join(bundledHome, "bin", "node")).then(() => true, (error) => {
        if (error.code !== "ENOENT") throw error;
        return false;
      });
      if (manifest.hyperbot?.home && !bundledRuntime) {
        throw new Error("Hyperbot payload declares a bundled runtime that is missing its Node executable.");
      }
      Object.assign(context.env, {
        SCIENCE_AGENT_AUTH_TOKEN: randomBytes(32).toString("hex"),
      });
      delete context.env.SCIENCE_AGENT_EXECUTOR;
      if (bundledRuntime) {
        for (const relative of [
          "bin/node",
          "server/dist/headless.js",
          "worker/worker.py",
          "worker/site-packages",
          "scripts/hyperbot-identity.mjs",
          "revision",
        ]) {
          await access(join(bundledHome, relative));
        }
        if (!manifest.hyperbot?.home) {
          throw new Error("Hyperbot payload embeds the runtime but omits manifest.hyperbot.home.");
        }
        // Let serve start the embedded runtime; do not inject a stub URL.
        delete context.env.SCIENCE_AGENT_HYPERBOT_URL;
        delete context.env.SCIENCE_AGENT_HYPERBOT_TOKEN;
        delete context.env.SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN;
        delete context.env.SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE;
        process.stdout.write("PASS Hyperbot payload: bundled runtime present, JiuwenSwarm and adapter absent\n");
      } else {
        // Legacy profile-only payloads still need an external Hyperbot stub.
        Object.assign(context.env, {
          SCIENCE_AGENT_HYPERBOT_URL: "http://127.0.0.1:1",
          SCIENCE_AGENT_HYPERBOT_TOKEN: randomBytes(32).toString("hex"),
          SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: randomBytes(32).toString("hex"),
          SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-smoke",
        });
        process.stdout.write("PASS Hyperbot payload: profile included (external headless), JiuwenSwarm and adapter absent\n");
      }
    }
    const extractLine = firstMatchingLine(extract.output, /Unpacked the runtime payload into/)
      ?? "payload manifest extracted";
    process.stdout.write(`PASS extract exit=0: ${extractLine}\n`);

    if (!options.keepWork) await rm(extractDirectory, { recursive: true, force: true });

    // run --help: USAGE 现在带 run 选项段
    const runHelp = await runCommand(options.binary, ["run", "--help"], context);
    const runHelpLine = firstMatchingLine(runHelp.stdout, /^Usage: ScienceDiscovery/);
    if (!runHelpLine || !/run options:/.test(runHelp.stdout)) {
      throw new Error("run --help did not print the run options section.");
    }
    process.stdout.write(`PASS run --help exit=0: ${runHelpLine}\n`);

    // run 无 serve:探活失败,非零退出 + ECONNREFUSED
    try {
      await runCommand(options.binary, ["run", "smoke question", "--auto-approve", "--output", "jsonl"], context);
      throw new Error("run without a serve unexpectedly exited 0.");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (!/ECONNREFUSED/.test(detail)) {
        throw new Error(`run without a serve did not report ECONNREFUSED: ${detail}`);
      }
      process.stdout.write(`PASS run no-serve: reported ECONNREFUSED\n`);
    }

    const serve = await runServe(options.binary, context, options.timeoutMs, false, manifest);
    await runServe(options.binary, context, options.timeoutMs, true, manifest);
    if (manifest.agentBackend === "hyperbot" && manifest.hyperbot?.home) {
      process.stdout.write("PASS bundled Hyperbot: cold and warm starts reached readiness without an external service\n");
    }
    process.stdout.write("PASS memory graph: bundled service, authentication, write/query, restart persistence and shutdown cleanup\n");
    process.stdout.write(
      `PASS serve exit=0 after SIGTERM, health=${serve.healthStatus}: ${serve.readyLine}\n`,
    );
  } finally {
    if (!options.keepWork) await rm(smokeRoot, { recursive: true, force: true });
    else process.stdout.write(`Smoke work directory kept at ${smokeRoot}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  smokeBinary(parseArguments(process.argv.slice(2))).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
