// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { prepareResearchPython } from './research-python-runtime.mjs';
import { currentTest, recordAgentBackend } from '../support/tagged/context.mjs';

const hyperbotControlCases = {
  'ST-SWARM-CONTROL-TEXT-EVENTS': 'the Control API streams text events and settles the run',
  'ST-SWARM-CONTROL-PACKAGE-RESTART': 'a Research Package survives an adapter restart and remains readable',
  'ST-SWARM-CONTROL-RESTART-REPLAY': 'restarting the adapter replays prior run events without duplication',
  'ST-SWARM-CONTROL-SIBLING-ISOLATION': 'sibling sessions keep isolated events and workspace state',
  'ST-SWARM-CONTROL-ARCHIVE-RESTORE': 'archiving and restoring a session keeps its transcript intact',
  'ST-SWARM-CONTROL-WORKSPACE-LIST': 'the Control API lists workspace files for the owned session',
  'ST-SWARM-CONTROL-WORKSPACE-READ': 'the Control API reads owned workspace file bytes',
  'ST-SWARM-CONTROL-MODEL-SWITCH': 'switching models applies to the next run',
  'ST-SWARM-CONTROL-COMPAT-SSE': 'the compatible SSE stream delivers run updates',
  'ST-SWARM-CONTROL-QUEUE-FIFO': 'queued runs drain in FIFO order',
  'ST-SWARM-CONTROL-CANCEL-QUEUED': 'cancelling a queued run leaves the active run untouched',
  'ST-SWARM-CONTROL-QUEUED-MODEL': 'a queued run uses its requested model',
  'ST-SWARM-CONTROL-ACTIVE-ARCHIVE': 'archiving an active session handles the in-flight run cleanly',
  'ST-SWARM-CONTROL-ACTIVE-DELETE': 'deleting an active session cleans up the in-flight run',
  'ST-SWARM-CONTROL-CURRENT-STOP': 'stopping the current run leaves the queue controlled',
  'ST-SWARM-CONTROL-BLANK-INPUT': 'blank input is rejected cleanly',
  'ST-SWARM-CONTROL-EVENT-OWNERSHIP': 'events stay scoped to their owning session',
};

export function registerSwarmProcessJourneys({ test }, group = 'transport') {
  assert.equal(group, 'transport', `Legacy JiuwenSwarm-only group removed: ${group}`);
  const execute = promisify(execFile);
  let python;
  for (const [id, purpose] of Object.entries(hyperbotControlCases)) {
    test(`${id} ${purpose}`, { timeout: 360000, tags: ['fixture:sdk', 'agent:required'] }, async () => {
      python ??= await prepareResearchPython('adapter', process.env.SCIENCE_ST_ADAPTER_PYTHON, ['test']);
      const backend = currentTest()?.entry.backend;
      const script = fileURLToPath(new URL('./swarm-process-journey.py', import.meta.url));
      const args = [script, '--case', id, '--backend', backend ?? 'jiuwenswarm'];
      const output = await execute(python, args, { timeout: 350000, maxBuffer: 2 * 1024 * 1024 }).catch(error => error);
      const report = output.stdout?.trim() ? JSON.parse(output.stdout.trim()) : { id, status: 'BLOCKED', error: output.message };
      if (process.env.SCIENCE_ST_JOURNEY_REPORT) appendFileSync(process.env.SCIENCE_ST_JOURNEY_REPORT, JSON.stringify(report) + '\n');
      assert.equal(report.status, 'PASS', JSON.stringify(report, null, 2));
      if (backend) recordAgentBackend(report.agentBackend);
    });
  }
}
