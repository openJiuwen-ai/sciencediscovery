// Four file-sharded Playwright processes, each owning one Swarm and adapter.
import { spawn } from 'node:child_process';
import { createWriteStream, readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { desktopReportTests, summarizePlaywrightReport } from './desktop-result.mjs';
import { startSwarm, verifySwarmRuntime, withoutSwarm } from '../test/support/tagged/swarm.mjs';

export async function runDesktopSystemLanes({ args, plan, resultDir, count }) {
  const children = new Set(), swarms = [];
  let cancelled = false;
  const runtimeBase = resolve(process.env.CI_RUNTIME_DIR || tmpdir());
  await mkdir(runtimeBase, { recursive: true });
  const runtime = await mkdtemp(join(runtimeBase, 'desktop-main-'));
  const read = path => JSON.parse(readFileSync(path, 'utf8'));
  const signalGroup = (child, signal) => {
    try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
  };
  const abort = () => {
    cancelled = true;
    for (const child of children) signalGroup(child, 'SIGTERM');
    for (const swarm of swarms) swarm.stop().catch(() => {});
  };
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  const execute = async (lane, output, extra) => {
    if (cancelled) throw new Error('Desktop main lanes cancelled');
    const log = createWriteStream(join(lane.directory, extra.includes('--list') ? 'collection.log' : 'playwright.log'));
    const child = spawn(process.execPath, [...args, '--workers=1', `--shard=${lane.index}/${count}`,
      '--output', join(lane.directory, 'test-results'), ...extra], {
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...lane.env, CI: '1', CI_RESULT_FILE: output, ROUND2_EVIDENCE_DIR: lane.directory, PLAYWRIGHT_GREP: '' },
    });
    children.add(child);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
      log.write(chunk);
      process.stdout.write(`[Desktop main ${lane.index}/${count}] ${chunk}`);
    });
    let killTimer;
    const stop = () => {
      signalGroup(child, 'SIGTERM');
      killTimer ??= setTimeout(() => signalGroup(child, 'SIGKILL'), 10_000);
    };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    try {
      return await new Promise((accept, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => accept(code ?? (signal ? 128 : 1)));
      });
    } finally {
      clearTimeout(killTimer);
      process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
      children.delete(child);
      await new Promise(done => log.end(done));
    }
  };
  const merge = reports => ({ suites: reports.flatMap(report => report.suites), errors: reports.flatMap(report => report.errors ?? []) });
  try {
    const lanes = [];
    // Freeze and reconcile all shards before starting any expensive runtime.
    for (let index = 1; index <= count; index++) {
      const directory = join(resultDir, `lane-${index}`);
      await mkdir(directory, { recursive: true });
      const lane = { index, directory, env: withoutSwarm(process.env) };
      const path = join(directory, 'plan.json');
      await Promise.all(['plan.json', 'playwright-results.json', 'summary.json', 'executions.jsonl']
        .map(name => rm(join(directory, name), { force: true })));
      if (await execute(lane, path, ['--list']) !== 0) throw new Error(`Lane ${index} collection failed`);
      lane.plan = read(path);
      if (lane.plan.errors?.length) throw new Error(`Lane ${index} collection reported errors`);
      lanes.push(lane);
    }
    const expected = desktopReportTests(plan);
    const selected = desktopReportTests(merge(lanes.map(lane => lane.plan)));
    if (selected.size !== expected.size || [...selected.keys()].some(key => !expected.has(key))) {
      throw new Error('Desktop main shards do not exactly cover the complete plan');
    }
    const outcomes = await Promise.allSettled(lanes.map(async lane => {
      if (!desktopReportTests(lane.plan).size) return { code: 0, report: { suites: [] }, index: lane.index, planned: 0 };
      const state = join(runtime, `lane-${lane.index}`);
      await mkdir(state, { recursive: true });
      if (cancelled) throw new Error('Desktop main lanes cancelled');
      if (process.env.ROUND2_SYSTEM_EXECUTOR === 'hyperbot') {
        const path = join(lane.directory, 'playwright-results.json');
        await rm(path, { force: true });
        const code = await execute(lane, path, []);
        const report = read(path);
        const accounting = summarizePlaywrightReport(lane.plan, report);
        await writeFile(join(lane.directory, 'summary.json'), JSON.stringify({ ...accounting, playwrightExitCode: code }, null, 2) + '\n');
        return { code, report, index: lane.index, ...accounting };
      }
      const swarm = startSwarm({ root: process.cwd(), log: join(lane.directory, 'swarm.log'), env: {
        ...lane.env, CI_RUNTIME_DIR: state, JIUWENSWARM_HOME: join(state, 'home'),
        JIUWENSWARM_INSTANCE: `desktop-main-${lane.index}-${randomUUID()}`,
        CI_SWARM_START_LOCK: join(runtime, '.swarm-start.lock'),
      } });
      swarms.push(swarm);
      try {
        lane.env = { ...lane.env, ...await swarm.ready };
        if (cancelled) throw new Error('Desktop main lanes cancelled');
        await verifySwarmRuntime(lane.env);
        const path = join(lane.directory, 'playwright-results.json');
        await rm(path, { force: true });
        const code = await execute(lane, path, []);
        const report = read(path);
        const accounting = summarizePlaywrightReport(lane.plan, report);
        await writeFile(join(lane.directory, 'summary.json'), JSON.stringify({ ...accounting, playwrightExitCode: code }, null, 2) + '\n');
        return { code, report, index: lane.index, ...accounting };
      } finally {
        await swarm.stop();
        // Keep diagnostics while removing the much larger temporary venvs.
        await copyFile(join(state, 'with-jiuwenswarm', 'jiuwenswarm-test.log'),
          join(lane.directory, 'jiuwenswarm-test.log')).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
    }));
    const reports = outcomes.flatMap(outcome => outcome.status === 'fulfilled' ? [outcome.value.report] : []);
    const report = merge(reports);
    await writeFile(join(resultDir, 'playwright-results.json'), JSON.stringify(report, null, 2) + '\n');
    const accounting = summarizePlaywrightReport(plan, report);
    const problems = [...accounting.problems];
    outcomes.forEach((outcome, i) => {
      if (outcome.status === 'rejected') problems.push(`Lane ${i + 1}: ${outcome.reason?.message ?? outcome.reason}`);
      else if (outcome.value.code !== 0 || (outcome.value.result && outcome.value.result !== 'PASS')) problems.push(`Lane ${i + 1} failed`);
    });
    if (cancelled) problems.push('Desktop main lanes cancelled');
    const success = !problems.length && accounting.result === 'PASS';
    return { ...accounting, problems, result: success ? 'PASS' : 'FAIL', exitCode: success ? 0 : 1,
      lanes: outcomes.map((outcome, i) => ({ lane: i + 1, status: outcome.status,
        ...(outcome.status === 'fulfilled' ? { exitCode: outcome.value.code, planned: outcome.value.planned } : { error: String(outcome.reason) }) })) };
  } finally {
    await Promise.allSettled(swarms.map(swarm => swarm.stop()));
    await rm(runtime, { recursive: true, force: true });
    process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort);
  }
}
