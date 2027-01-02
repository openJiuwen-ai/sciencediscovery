// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { spawnSync } from 'node:child_process';

import { preflight } from './environment.mjs';

/**
 * Ask the runtime itself for the Ascend device target. A probe is the only way
 * preflight learns a capability: an exported variable answers for any host that
 * copied it, and a plan's `npu:required` must not go green on a machine that
 * has no device.
 */
const ASCEND_CHECK = [
  'import mindspore as ms',
  'ms.set_context(device_target="Ascend")',
  'print(ms.get_context("device_target"))',
].join('; ');

/**
 * The NPU capability probe. It runs the interpreter the NPU environment
 * provides — `SCIENCE_AGENT_NPU_PYTHON`, falling back to `python3` — and
 * answers true only when that interpreter really selects an Ascend target, so a
 * missing interpreter, a missing MindSpore or a CPU-only build all answer
 * false. Both the interpreter and the runner are injectable so the contract can
 * be exercised without a device.
 */
export function npuProbe({ env = process.env, spawn = spawnSync, timeoutMs = 120_000 } = {}) {
  return () => {
    const python = env.SCIENCE_AGENT_NPU_PYTHON?.trim() || 'python3';
    const result = spawn(python, ['-c', ASCEND_CHECK], { env, encoding: 'utf8', timeout: timeoutMs });
    if (result.status !== 0 || typeof result.stdout !== 'string') return false;
    return result.stdout.trim().split('\n').at(-1) === 'Ascend';
  };
}

/**
 * The preflight every entry point runs. It supplies the probes this host can
 * answer for itself, built from the same environment preflight inspects, so a
 * caller cannot pass an environment and have the probe read another one.
 * Passing no probes to `preflight` itself still checks nothing, so an
 * `npu:required` entry on an unprobed host stays `UNVERIFIED_CAPABILITY`.
 */
export function preflightPlan(plan, { env = process.env, probes, ...options } = {}) {
  return preflight(plan, { ...options, env, probes: probes ?? { npu: npuProbe({ env }) } });
}
