// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/** Prepare only this journey's isolated service runtime. Shared selection and
 * worker behavior remain unchanged; dependencies resolve from the locked repo.
 */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
const execute = promisify(execFile);
const repo = fileURLToPath(new URL('../../', import.meta.url));
const prepared = new Map();
export function prepareResearchPython(service, override, extras = [], requirements = []) {
  const python = override ?? fileURLToPath(new URL(`../../services/${service}/.venv/bin/python`, import.meta.url));
  if (prepared.has(python)) return prepared.get(python);
  const preparation = (async () => {
    // An explicit runtime is caller managed and never modified by the fixture.
    if (override) return python;
    await execute('uv', ['sync', '--project', `services/${service}`, '--locked', '--inexact', ...extras.flatMap(extra => ['--extra', extra])], {
      cwd: repo, env: { ...process.env, UV_PROJECT_ENVIRONMENT: fileURLToPath(new URL(`../../services/${service}/.venv`, import.meta.url)) }, timeout: 240000, maxBuffer: 1024 * 1024,
    });
    if (requirements.length) await execute('uv', ['pip', 'install', '--python', python, ...requirements], { cwd: repo, timeout: 240000, maxBuffer: 1024 * 1024 });
    return python;
  })();
  prepared.set(python, preparation);
  return preparation;
}
