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

import * as native from 'node:test';
import { createTest as taggedTest } from './node.mjs';
import { hostPlatform, hostArch } from './environment.mjs';

const declares = (tags, group, value) => {
  const declared = tags.filter(tag => tag.startsWith(`${group}:`));
  return !declared.length || declared.includes(`${group}:${value}`);
};
const swarmMissing = () => process.env.SCIENCE_AGENT_EXECUTOR !== 'jiuwenswarm' || !process.env.SCIENCE_AGENT_ADAPTER_URL;
const swarmUnavailable = 'requires the tagged JiuwenSwarm runner or scripts/with-jiuwenswarm.sh';

/**
 * A package's own `node --test` command has no plan and no target, so a file
 * that declares another platform has nothing it can run there. Registering
 * nothing is what those files did before they were tagged, when each test
 * skipped itself on the wrong host — but the runner counts the *file* as one
 * passing test, so "excluded by a tag" and "ran and passed" printed the same
 * `# tests 1 / # pass 1 / # skipped 0`. One skipped case puts the exclusion in
 * the tally, with the host and the tag that caused it.
 */
function inapplicable(reason) {
  native.test('platform-inapplicable', { skip: reason }, () => {});
  const declaration = () => {};
  declaration.skip = declaration; declaration.todo = declaration; declaration.only = declaration;
  const hooks = Object.fromEntries(['before', 'after', 'beforeEach', 'afterEach'].map(name => [name, () => {}]));
  Object.assign(declaration, hooks);
  return { ...native, test: declaration, it: declaration, describe: declaration, ...hooks };
}

/**
 * Keep package-level `node --test` commands working while a shared run freezes
 * declarations. The platform check below belongs to this convenience path only:
 * the shared plan selects from the tags alone and never consults the host, so
 * a macOS case is absent from a Linux plan and present in a macOS one either
 * way.
 */
export function createTest(file, options) {
  if (globalThis[Symbol.for('sciencediscovery.tagged.registry')]) return taggedTest(file, options);
  const tags = options?.tags ?? [];
  const hostOs = hostPlatform(process.platform);
  const hostCpu = hostArch(process.arch);
  const unmet = [];
  if (!declares(tags, 'os', hostOs)) unmet.push('os');
  if (!declares(tags, 'arch', hostCpu)) unmet.push('arch');
  if (!unmet.length && tags.includes('swarm:required') && swarmMissing()) return inapplicable(swarmUnavailable);
  if (!unmet.length && tags.includes('agent:required')) return inapplicable('requires a tagged plan with an explicit Agent backend');
  if (!unmet.length && !options?.runtimeCaseTags) return native;
  if (!unmet.length) {
    // Runtime-bound cases belong to the frozen plan. Ordinary cases sharing
    // the file can still run through the package's node --test command.
    const test = new Proxy(native.test, { apply(target, receiver, args) {
      const [name, options, body] = args;
      if (options?.tags?.includes('agent:required')) {
        return native.test(name, { skip: 'requires a tagged plan with an explicit Agent backend' }, body);
      }
      if (options?.tags?.includes('swarm:required') && swarmMissing()) {
        return native.test(name, { skip: swarmUnavailable }, body);
      }
      return Reflect.apply(target, receiver, args);
    } });
    return { ...native, test, it: test };
  }
  const declared = tags.filter(tag => unmet.some(group => tag.startsWith(`${group}:`)));
  return inapplicable(`host ${hostOs}/${hostCpu} is not declared by ${declared.join(', ')}`);
}
