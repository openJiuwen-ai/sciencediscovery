// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { validatePlan } from '../test/support/tagged/plan.mjs';
import {
  HOSTED_MOCKED_LOCAL_CONCURRENCY,
  mockedShards,
  PARALLEL_MOCKED_SHARDS,
  SELF_HOSTED_MOCKED_LOCAL_CONCURRENCY,
} from '../test/support/tagged/execution.mjs';
import { SELF_HOSTED_ARM64_RUNNER, SELF_HOSTED_PR_ARM64_RUNNER, SELF_HOSTED_PR_RUNNER, SELF_HOSTED_HEAVY_RUNNER } from './tier-policy.mjs';

// Every mocked shard runs on the self-hosted pool once merge-queue routing is on,
// and on the separate PR pool for a trusted pull request. The
// short `governed` and `literature` shards were the ones still waiting for hosted
// capacity at the end of L2. A new shard stays hosted until it is listed here.
export const SELF_HOSTED_MOCKED_SHARDS = Object.freeze(new Set([
  'standard-config',
  'standard-journeys',
  'research',
  'governed',
  'literature',
]));

// Standard shards that a self-hosted runner splits over four isolated local
// stacks instead of two. `standard-config` stays at two: its JiuwenSwarm
// supplemental checks run on lane 0 after that lane's journeys, and they still
// depend on state those journeys leave on the stack. With four lanes, lane 0
// ran 13 instead of 34 journeys before the checks and the `skills` check no
// longer saw `read_skill_resource` offered.
export const SELF_HOSTED_FOUR_STACK_SHARDS = Object.freeze(new Set(['standard-journeys']));

export function buildMockedMatrix(plan, { selfHostedMergeQueue = false, selfHostedPr = false, runnerArch = 'X64' } = {}) {
  if (!['X64', 'ARM64'].includes(runnerArch)) throw new Error(`Unsupported self-hosted runner architecture: ${runnerArch}`);
  const pool = selfHostedMergeQueue === true
    ? (runnerArch === 'ARM64' ? SELF_HOSTED_ARM64_RUNNER : SELF_HOSTED_HEAVY_RUNNER)
    : selfHostedPr === true
      ? (runnerArch === 'ARM64' ? SELF_HOSTED_PR_ARM64_RUNNER : SELF_HOSTED_PR_RUNNER) : null;
  const include = mockedShards(plan).map(({ name }) => {
    const selfHosted = pool !== null && SELF_HOSTED_MOCKED_SHARDS.has(name);
    return {
      shard: name,
      runner: selfHosted ? [...pool] : 'ubuntu-latest',
      target_arch: selfHosted ? (runnerArch === 'ARM64' ? 'arm64' : 'amd64') : 'amd64',
      self_hosted: selfHosted,
      local_concurrency: PARALLEL_MOCKED_SHARDS.has(name)
        ? (selfHosted && SELF_HOSTED_FOUR_STACK_SHARDS.has(name)
          ? SELF_HOSTED_MOCKED_LOCAL_CONCURRENCY
          : HOSTED_MOCKED_LOCAL_CONCURRENCY)
        : 1,
    };
  });
  // One worker per isolated mocked stack. The ceiling guards against a plan that
  // silently fans out into an unbounded number of stacks; `governed` joined it for
  // the offline governed-download journeys, which need their own API entrypoint.
  if (!include.length || include.length > 5) throw new Error('Invalid mocked E2E matrix size');
  return { include };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const plan = validatePlan(JSON.parse(readFileSync(process.argv[2], 'utf8')));
  const matrix = buildMockedMatrix(plan, {
    selfHostedMergeQueue: process.env.CI_SELF_HOSTED_MERGE_QUEUE === 'true',
    selfHostedPr: process.env.CI_SELF_HOSTED_PR === 'true',
    runnerArch: process.env.CI_RUNNER_ARCH || 'X64',
  });
  appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(matrix)}\n`);
  const selfHostedCount = matrix.include.filter(entry => entry.self_hosted).length;
  console.log(
    `${plan.entries.length} mocked identities, ${matrix.include.length} isolated workers ` +
    `(${selfHostedCount} self-hosted); backend=${plan.execution.backend}`,
  );
}
