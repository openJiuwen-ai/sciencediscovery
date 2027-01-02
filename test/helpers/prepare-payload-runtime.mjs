// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
// On a Windows-mounted Linux checkout, prepare real production service bytes
// on native storage before running payload-system.test.ts:
// node test/helpers/prepare-payload-runtime.mjs /tmp/owned-new-runtime
// SCIENCE_AGENT_TEST_DEPLOYED_APP=/tmp/owned-new-runtime node --import tsx --test services/launcher/src/payload-system.test.ts
// --resume is only for completing an interrupted copy of the same built tree.
import { mkdir, readFile, readdir, realpath, symlink, writeFile, access, lstat, unlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve, join, dirname, relative } from 'node:path';
import { createHash } from 'node:crypto';
const run = promisify(execFile);
const repository = process.cwd(), destination = resolve(process.argv[2]);
await mkdir(destination, { recursive: process.argv.includes('--resume') });
const copied = new Map();
async function deploy(source, target) {
  source = await realpath(source);
  if (copied.has(source)) return copied.get(source);
  copied.set(source, target);
  await mkdir(target, { recursive: true });
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const workspace = manifest.name.startsWith('@sciencediscovery/');
  const entries = (await readdir(source, { withFileTypes: true })).filter(entry => {
    if (['node_modules', '.git', '.venv', 'test', 'tests', 'docs', 'examples'].includes(entry.name)) return false;
    if (!workspace) return true;
    return entry.isFile() || ['dist', 'workloads'].includes(entry.name) || (manifest.name === '@sciencediscovery/network' && entry.name === 'src');
  });
  if (!await access(join(target, 'package.json')).then(() => true, () => false)) {
    await run('cp', ['-a', '--', ...entries.map(entry => join(source, entry.name)), target]);
  }
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies })) {
    let dependency;
    for (let directory = source;; directory = dirname(directory)) {
      try { dependency = await realpath(join(directory, 'node_modules', name)); break; }
      catch { if (dirname(directory) === directory) break; }
    }
    if (!dependency) {
      if (manifest.dependencies?.[name]) throw new Error(`Missing actual dependency ${name} from ${source}`);
      continue;
    }
    const selected = copied.get(dependency) ?? join(destination, 'node_modules', '.owned-store', createHash('sha256').update(dependency).digest('hex').slice(0, 16));
    const installed = await deploy(dependency, selected);
    const link = join(target, 'node_modules', name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(relative(dirname(link), installed), link, 'dir').catch(async error => {
      if (error.code !== 'EEXIST' || await realpath(link) !== await realpath(installed)) throw error;
    });
  }
  return target;
}
await deploy(join(repository, 'services/api'), join(destination, 'services/api'));
const runnerTarget = join(destination, 'services/runner');
const deployedRunner = await deploy(join(repository, 'services/runner'), runnerTarget);
if (deployedRunner !== runnerTarget) {
  if (await lstat(runnerTarget).then(info => info.isSymbolicLink(), () => false)) await unlink(runnerTarget);
  await mkdir(runnerTarget, { recursive: true });
  await run('cp', ['-a', '--', `${deployedRunner}/.`, runnerTarget]);
  async function rebaseLinks(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const original = join(directory, entry.name), relocated = join(runnerTarget, relative(deployedRunner, original));
      if (entry.isSymbolicLink()) {
        const actual = await realpath(original);
        await unlink(relocated); await symlink(relative(dirname(relocated), actual), relocated, 'dir');
      } else if (entry.isDirectory()) await rebaseLinks(original);
    }
  }
  await rebaseLinks(join(deployedRunner, 'node_modules'));
}
for (const folder of ['config', 'skills', 'resources']) {
  try { await run('cp', ['-a', '--', join(repository, folder), destination]); }
  catch (error) { if (folder !== 'resources') throw error; }
}
await writeFile(join(destination, 'owned-deployment.json'), JSON.stringify({ repository, packages: copied.size, preparedAt: new Date().toISOString() }));
console.log(JSON.stringify({ destination, packages: copied.size }));
