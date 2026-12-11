#!/usr/bin/env node
// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { appendFileSync, createWriteStream, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
 * Start the run's one JiuwenSwarm instance and its one adapter, through the
 * same `scripts/with-jiuwenswarm.sh` a person uses by hand. The wrapper runs
 * this module's `hold` mode as its command: that reports the variables the
 * wrapper exported on stdout, then waits for its stdin to close. Closing it is
 * how `stop()` ends the hold, after which the wrapper stops what it started.
 *
 * `ready` resolves to those variables, which a declaring worker adds to its
 * environment, or rejects with the wrapper's own reason if it gave up first.
 * The instance has one tool server, so it serves one adapter, and the adapter
 * serves one test at a time: the caller's queue, not this function, keeps
 * declaring work from overlapping.
 */
export function startSwarm({ root, env, log }) {
  const output = createWriteStream(log, { flags: 'a' });
  const child = spawn('bash', [join(root, 'scripts/with-jiuwenswarm.sh'), process.execPath, self, 'hold'], {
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
    closed.then(code => reject(new Error(`SWARM_UNAVAILABLE: scripts/with-jiuwenswarm.sh exited ${code}; inspect ${log}`)));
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

function appendPoolLog(log, line) {
  if (!log) return;
  mkdirSync(dirname(log), { recursive: true });
  appendFileSync(log, `${line}\n`);
}

function deferredSlot() {
  let resolveSlot, rejectSlot;
  const promise = new Promise((res, rej) => { resolveSlot = res; rejectSlot = rej; });
  // A failed start is reported by each declaring group; it is not an unhandled rejection here.
  promise.catch(() => {});
  return { promise, resolve: resolveSlot, reject: rejectSlot, settled: false, readyMs: null, poolElapsedMs: null, started: null, log: null, instance: null, error: null };
}

/**
 * Start `count` isolated JiuwenSwarm instances and adapters, one per active
 * slot. Slots launch sequentially so each instance finishes binding its
 * auto-allocated loopback ports before the next probes, while slot 0 can start
 * executing tests as soon as it is ready. Each slot keeps its own runtime
 * directory, `JIUWENSWARM_HOME`, `JIUWENSWARM_INSTANCE`, and adapter, outside
 * `outputDir` so CI result artifacts never pick up Python virtualenvs.
 */
export function startSwarmPool({ root, env = process.env, outputDir, count = 1, log, signal, start = startSwarm }) {
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`Swarm pool count must be a positive integer, got ${count}`);
  }
  const requestedAt = Date.now();
  const records = Array.from({ length: count }, deferredSlot);
  let stopped = false;
  let stopping;

  const failRemaining = (fromIndex, error, recordError = true) => {
    for (let i = fromIndex; i < records.length; i++) {
      if (records[i].settled) continue;
      records[i].settled = true;
      if (recordError) records[i].error = error.message;
      records[i].reject(error);
    }
  };

  const waitReadyOrStop = (handle) => {
    if (!signal) return handle.ready;
    if (signal.aborted) return Promise.reject(new Error('Swarm pool startup aborted'));
    return new Promise((res, rej) => {
      const onAbort = () => rej(new Error('Swarm pool startup aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      handle.ready.then(
        value => { signal.removeEventListener('abort', onAbort); res(value); },
        error => { signal.removeEventListener('abort', onAbort); rej(error); },
      );
    });
  };

  const runtimeBase = resolve(env.CI_RUNTIME_DIR || join(root, '.tmp', 'ci-runtime'));
  const baseInstance = env.JIUWENSWARM_INSTANCE || 'sd-test';

  (async () => {
    for (let slot = 0; slot < count; slot++) {
      if (stopped || signal?.aborted) {
        failRemaining(slot, new Error('Swarm pool startup aborted'));
        return;
      }
      const record = records[slot];
      let slotEnv = env;
      let slotLog = log;
      let slotInstance = baseInstance;
      if (count > 1) {
        slotInstance = `${baseInstance}-${slot + 1}`;
        const slotRuntimeDir = join(runtimeBase, `swarm-slot-${slot + 1}`);
        const slotHome = join(slotRuntimeDir, 'home');
        // Clear any leftover instance registry from an interrupted run so
        // JiuwenSwarm allocates fresh non-colliding ports for this slot.
        rmSync(slotHome, { recursive: true, force: true });
        slotEnv = { ...env, CI_RUNTIME_DIR: slotRuntimeDir, JIUWENSWARM_INSTANCE: slotInstance, JIUWENSWARM_HOME: slotHome };
        delete slotEnv.SCIENCE_AGENT_TEST_ADAPTER_PORT;
        slotLog = outputDir ? join(outputDir, `swarm-slot-${slot + 1}.log`) : `${log}.slot-${slot + 1}`;
        mkdirSync(dirname(slotLog), { recursive: true });
        appendPoolLog(log, `[slot ${slot + 1}/${count}] starting ${slotInstance} (log: ${slotLog})`);
      }
      record.log = slotLog;
      record.instance = slotInstance;
      const slotStartedAt = Date.now();
      const handle = start({ root, env: slotEnv, log: slotLog });
      record.started = handle;
      try {
        const exported = await waitReadyOrStop(handle);
        if (stopped) return;
        const now = Date.now();
        record.readyMs = now - slotStartedAt;
        record.poolElapsedMs = now - requestedAt;
        record.instance = exported.JIUWENSWARM_INSTANCE ?? slotInstance;
        record.settled = true;
        record.resolve(exported);
        if (count > 1) {
          appendPoolLog(log, `[slot ${slot + 1}/${count}] ready in ${record.readyMs}ms (pool +${record.poolElapsedMs}ms, ${record.instance}, ${exported.SCIENCE_AGENT_ADAPTER_URL ?? 'unknown'})`);
        }
      } catch (error) {
        if (stopped) return;
        record.settled = true;
        record.error = error?.message ?? String(error);
        record.reject(error);
        if (count > 1) {
          appendPoolLog(log, `[slot ${slot + 1}/${count}] failed: ${record.error}`);
        }
        // Abort remaining unstarted slots so a broken JiuwenSwarm install
        // fails fast rather than timing out sequentially for every slot.
        failRemaining(slot + 1, error);
        return;
      }
    }
  })();

  const ready = (slot = 0) => {
    if (!Number.isInteger(slot) || slot < 0 || slot >= records.length) {
      throw new RangeError(`Swarm slot ${slot} out of range (0..${records.length - 1})`);
    }
    return records[slot].promise;
  };

  const isReady = (slot = 0) => Boolean(records[slot]?.settled);

  const readyMs = () => records[0]?.readyMs ?? null;

  const instances = () => records.map((record, slot) => ({
    slot,
    instance: record.instance,
    readyMs: record.readyMs,
    poolElapsedMs: record.poolElapsedMs,
    log: record.log,
    ...(record.error ? { error: record.error } : {}),
  }));

  const stop = () => stopping ??= (async () => {
    stopped = true;
    failRemaining(0, new Error('Swarm pool stopped'), false);
    const started = records.map(record => record.started).filter(Boolean);
    const settled = await Promise.allSettled(started.map(handle => handle.stop()));
    let exitCode = 0;
    for (const item of settled) {
      if (item.status === 'rejected') {
        if (exitCode === 0) exitCode = 1;
      } else if (item.value && exitCode === 0) {
        exitCode = item.value;
      }
    }
    if (count > 1) {
      appendPoolLog(log, `[pool] stopped ${started.length}/${count} instance(s) (exit ${exitCode})`);
    }
    return exitCode;
  })();

  return { count, ready, isReady, readyMs, instances, stop };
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
