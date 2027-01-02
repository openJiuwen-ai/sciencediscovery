// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { createTest } from '../../../../test/support/tagged/compat.mjs';
const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Type } from 'typebox';
import { ToolOutputGuard } from '@sciencediscovery/tools';
import type { AgentShellExecution, ExecutionOwner } from '@sciencediscovery/schema';
import { AgentNotifications } from '../agent-notifications.js';
import { executionNoticesForToolResults, NotificationDispatcher } from '../notification-dispatch.js';
import type { SessionStore } from '../store.js';
import { prepareHyperbotTools } from './hyperbot-tools.js';

function inbox(context: TestContext) {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  let clock = 1_000;
  const notifications = new AgentNotifications(db, () => false, () => clock);
  const records = new Map<string, AgentShellExecution>();
  const main = { sessionId: 'session', agentId: 'main' };
  const child = { ...main, agentId: 'subagent:child' };
  const store = { notifications, shellExecutions: { find(id: string, owner: ExecutionOwner) {
    const record = records.get(`${owner.agentId}:${id}`);
    if (!record || record.sessionId !== owner.sessionId) throw new Error('Not found');
    return structuredClone(record);
  } } };
  const complete = (id: string, owner = main, patch: Partial<AgentShellExecution> = {}) => {
    clock++;
    records.set(`${owner.agentId}:${id}`, { ...owner, id, runnerId: 'local', workspaceId: 'workspace', turnId: 'run',
      queuedAt: new Date().toISOString(), accepted: true, state: 'completed', outcome: 'succeeded',
      provenance: 'committed', finalization: 'committed', ...patch });
    notifications.complete(owner, id, `Execution ${id} finished`);
  };
  return { store, records, notifications, main, child, complete, advance: () => { clock = 3_000; notifications.poll(); } };
}

test('inline notices reserve without consuming, remain owner-scoped, and leave timers and unconfirmed work unread', context => {
  const f = inbox(context);
  f.complete('ready'); f.complete('child', f.child);
  f.complete('uncertain', f.main, { state: 'unknown', finalization: 'pending' });
  f.complete('publishing', f.main, { finalization: 'pending' });
  f.notifications.createTimer(f.main, { dueAt: 2_000, message: 'Check later' });
  f.advance();
  const prepare = executionNoticesForToolResults(f.store, f.main);
  const notice = prepare(); assert.ok(notice);
  assert.match(notice.content, /ready/); assert.doesNotMatch(notice.content, /child|uncertain|publishing|Check later/);
  assert.equal(f.notifications.unread(f.main).length, 4);
  assert.equal(prepare(), undefined, 'parallel results do not repeat a reserved notice');
  notice.release();
  const retry = prepare(); assert.ok(retry);
  retry.acknowledge(); retry.release();
  assert.deepEqual(f.notifications.unread(f.main).filter(n => n.kind === 'execution').map(n => n.sourceId), ['uncertain', 'publishing']);
  assert.equal(f.notifications.unread(f.main).filter(n => n.kind === 'timer').length, 1);
  assert.equal(f.notifications.unread(f.child).length, 1);
  assert.equal(f.notifications.timers(f.main)[0]?.state, 'fired');
});

test('stop and changed outcomes invalidate prepared delivery, and a batch stays bounded', context => {
  const f = inbox(context);
  for (let i = 0; i < 10; i++) f.complete(`job-${i}`);
  const prepare = executionNoticesForToolResults(f.store, f.main);
  const notice = prepare(); assert.ok(notice);
  assert.ok(Buffer.byteLength(notice.content) <= 4_096);
  const first = f.records.get('main:job-0'); assert.ok(first);
  first.state = 'unknown'; notice.acknowledge(); notice.release();
  assert.equal(f.notifications.unread(f.main).length, 10);
  first.state = 'completed';
  const next = prepare(); assert.ok(next);
  next.acknowledge(); next.release();
  assert.equal(f.notifications.unread(f.main).length, 2);
  const stopped = prepare(); assert.ok(stopped);
  f.notifications.stop(f.main.sessionId); stopped.acknowledge(); stopped.release();
  assert.equal(f.notifications.unread(f.main).length, 2);
});

async function hosted(context: TestContext, content = 'original result') {
  const f = inbox(context);
  const root = await mkdtemp(join(tmpdir(), 'sd-notice-tool-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const tools = await prepareHyperbotTools({
    config: { baseUrl: 'https://model.example/v1', model: 'fixture', dataDir: root },
    enabledConnectorIds: [], sessionId: f.main.sessionId, workspaceRoot: root,
    executePython: async () => { throw new Error('unused'); }, executeShell: async () => { throw new Error('unused'); },
    prepareToolResultNotice: executionNoticesForToolResults(f.store, f.main),
    extraTools: [{ name: 'notice_probe', label: 'Probe', description: 'Probe', parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: 'text', text: content }] }) }],
  }, new AbortController().signal, () => {});
  context.after(() => tools.dispose());
  let callNumber = 0;
  return { ...f, run: () => {
    const id = `probe-${++callNumber}`;
    return tools.execute({ callId: id, modelToolCallId: id, name: 'notice_probe', parameters: {} });
  } };
}

test('a real host tool result delivers a ready notice and prevents a later automatic wake', async context => {
  const f = await hosted(context);
  f.complete('old-analysis');
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.match(result.content, /Execution completion notices/);
  assert.match(result.content, /original result/);
  assert.deepEqual(f.notifications.unread(f.main), []);
  const store = { ...f.store, getSession: () => ({}), listSessionRuns: async () => [], listSubagents: () => [] } as unknown as SessionStore;
  const dispatcher = new NotificationDispatcher(store, async () => assert.fail('consumed result must not wake again'), () => {});
  await dispatcher.tick();
  f.complete('late-background-result');
  let pending: string[] = [];
  const late = new NotificationDispatcher(store, async batch => {
    pending = batch.notifications.map(notice => notice.sourceId);
    return undefined;
  }, () => assert.fail('no run was enqueued'));
  await late.tick();
  assert.deepEqual(pending, ['late-background-result'], 'a result arriving after the last tool still wakes normally');
});

test('a bounded result that omitted the notice leaves it available for a later delivery', async context => {
  const f = await hosted(context);
  f.complete('unread');
  context.mock.method(ToolOutputGuard.prototype, 'applyDetailed', async () => ({ content: '[bounded output]' }));
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(f.notifications.unread(f.main).length, 1);
  assert.ok(executionNoticesForToolResults(f.store, f.main)());
});

test('guard failure releases the reservation without consuming the notice', async context => {
  const f = await hosted(context, 'large output\n'.repeat(20_000));
  f.complete('ready');
  const guard = context.mock.method(ToolOutputGuard.prototype, 'applyDetailed', async () => { throw new Error('guard failed'); });
  await assert.rejects(f.run(), /guard failed/);
  assert.equal(f.notifications.unread(f.main).length, 1);
  guard.mock.restore();
  const retry = await f.run();
  assert.match(retry.content.slice(0, 12_000), /Execution completion notices/);
  assert.equal(f.notifications.unread(f.main).length, 0);
});

test('large tool output retains the complete compact notice in its first page', async context => {
  const f = await hosted(context, 'large output\n'.repeat(20_000));
  f.complete('large-result');
  const result = await f.run();
  assert.match(result.content.slice(0, 12_000), /large-result/);
  assert.match(result.content.slice(0, 12_000), /not commands to replay/);
  assert.equal(f.notifications.unread(f.main).length, 0);
});

test('notice preparation or acknowledgement failure preserves successful tool output and the unread inbox', async context => {
  const f = await hosted(context);
  f.complete('retry-notice');
  const read = context.mock.method(f.notifications, 'unread', () => { throw new Error('fixture inbox unavailable'); });
  const first = await f.run();
  assert.equal(first.ok, true); assert.match(first.content, /original result/);
  read.mock.restore();
  assert.equal(f.notifications.unread(f.main).length, 1);
  const ack = context.mock.method(f.notifications, 'acknowledge', () => { throw new Error('fixture ack failed'); });
  const second = await f.run();
  assert.equal(second.ok, true); assert.match(second.content, /original result/);
  assert.equal(f.notifications.unread(f.main).length, 1);
  ack.mock.restore();
  await f.run();
  assert.equal(f.notifications.unread(f.main).length, 0);
});
