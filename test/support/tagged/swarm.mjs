#!/usr/bin/env node
// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { createWriteStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SlotUnavailableError } from './scheduler.mjs';

/**
 * What points a process at a JiuwenSwarm instance and its adapter. A worker
 * whose tests do not declare `swarm:required` gets none of these, whatever the
 * shell that started the run exported, so even a test that boots
 * `createApiServer` stays on the built-in loop and never reaches the instance.
 */
export const swarmVariables = Object.freeze([
  'SCIENCE_AGENT_EXECUTOR', 'SCIENCE_AGENT_ADAPTER_URL', 'SCIENCE_AGENT_ADAPTER_TOKEN',
  'SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS', 'SCIENCE_AGENT_JIUWENSWARM_OVERRIDES', 'JIUWENSWARM_GATEWAY_URL', 'JIUWENSWARM_MGMT_URL',
]);

export function withoutSwarm(env) {
  const copy = { ...env };
  for (const name of swarmVariables) delete copy[name];
  return copy;
}

/** Check the adapter and gateway before starting the product under test. */
export async function verifySwarmRuntime(env = process.env) {
  assert.equal(env.SCIENCE_AGENT_EXECUTOR, 'jiuwenswarm',
    'Start the test with scripts/with-jiuwenswarm.sh or the tagged JiuwenSwarm runner');
  assert.ok(env.SCIENCE_AGENT_ADAPTER_URL, 'The JiuwenSwarm runner must provide the Adapter URL');
  const token = env.SCIENCE_AGENT_ADAPTER_TOKEN;
  const response = await fetch(new URL('/agent/info', env.SCIENCE_AGENT_ADAPTER_URL), {
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const info = await response.json();
  assert.equal(info.adapter, true);
  assert.equal(info.executor, 'jiuwenswarm');
  assert.equal(info.jiuwenswarm?.reachable, true, 'The Adapter must reach the JiuwenSwarm gateway');
}

/** What the wrapper hands a declaring worker: the variables above plus which instance they name. */
const handed = [...swarmVariables, 'JIUWENSWARM_INSTANCE', 'JIUWENSWARM_HOME'];

const self = fileURLToPath(import.meta.url);

/**
 * The shell that runs the wrapper. On Windows that is Git Bash, named by its
 * path: the wrapper needs the tools it ships, and a bare `bash` can resolve to
 * the WSL launcher in System32, which Windows looks up before any PATH entry.
 */
export function wrapperShell(platform = process.platform, env = process.env, exists = existsSync) {
  if (platform !== 'win32') return 'bash';
  const candidates = [env.EXEPATH, 'C:\\Program Files\\Git'].filter(Boolean).map(root => join(root, 'bin', 'bash.exe'));
  return candidates.find(exists) ?? 'bash';
}

/**
 * Start one JiuwenSwarm instance and its one adapter, through the same
 * `scripts/with-jiuwenswarm.sh` a person uses by hand. The wrapper runs this
 * module's `hold` mode as its command: that reports the variables the wrapper
 * exported on stdout, then waits for its stdin to close. Closing it is how
 * `stop()` ends the hold, after which the wrapper stops what it started.
 *
 * `ready` resolves to those variables, which a declaring worker adds to its
 * environment, or rejects with the wrapper's own reason if it gave up first.
 * The instance has one tool server, so it serves one adapter, and the adapter
 * serves one test at a time: the caller's queue, not this function, keeps
 * declaring work from overlapping on one instance.
 *
 * Which instance this is comes from `env` (`JIUWENSWARM_INSTANCE`, and the
 * `CI_RUNTIME_DIR`/`JIUWENSWARM_HOME` its state lives under), so a caller that
 * wants declaring work to overlap starts this once per instance and hands each
 * worker the variables of the instance it holds.
 */
export function startSwarm({ root, env, log }) {
  const output = createWriteStream(log, { flags: 'a' });
  const child = spawn(wrapperShell(), [join(root, 'scripts/with-jiuwenswarm.sh'), process.execPath, self, 'hold'], {
    cwd: root, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.pipe(output, { end: false });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve(code ?? (signal ? 128 : 1))));
  child.once('error', error => output.write(`${error.stack}\n`));
  const ready = new Promise((resolve, reject) => {
    let buffer = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try { resolve(JSON.parse(buffer.slice(0, end))); } catch (error) { reject(error); }
    });
    closed.then(code => reject(new SlotUnavailableError(`SWARM_UNAVAILABLE: scripts/with-jiuwenswarm.sh exited ${code}; inspect ${log}`)));
  });
  // A failed start is reported by each declaring group; it is not an unhandled rejection here.
  ready.catch(() => {});
  let stopping;
  const stop = () => stopping ??= (async () => {
    child.stdin.end();
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    }, 60_000);
    const code = await closed;
    clearTimeout(timer);
    await new Promise(resolve => output.end(resolve));
    return code;
  })();
  return { ready, stop };
}

/** The wrapper's command: hand its exports back, then hold the instance until released. */
function hold() {
  const exported = Object.fromEntries(handed.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
  process.stdout.write(`${JSON.stringify(exported)}\n`);
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === 'hold') hold();
