// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
// Only called for the disposable real E2E stack, after health and before tasks.
const url = new URL('/api/quota-settings', process.env.E2E_API_URL);
const headers = { authorization: `Bearer ${process.env.E2E_API_TOKEN}`, 'content-type': 'application/json' };
const current = await fetch(url, { headers });
if (!current.ok) throw new Error(`Read quotas: HTTP ${current.status}`);
const saved = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({ ...await current.json(), maxConcurrentSubagents: 2 }) });
if (!saved.ok) throw new Error(`Save quotas: HTTP ${saved.status}`);
const checked = await fetch(url, { headers });
if (!checked.ok || (await checked.json()).maxConcurrentSubagents !== 2) throw new Error('Concurrency read-back failed');
console.log('Real E2E: maxConcurrentSubagents=2 verified');

const sources = {};
if (process.env.CI_E2E_PIP_SOURCE) sources.pipSource = process.env.CI_E2E_PIP_SOURCE;
if (process.env.CI_E2E_CONDA_SOURCE) sources.condaSource = process.env.CI_E2E_CONDA_SOURCE;
if (Object.keys(sources).length) {
  const sourcesUrl = new URL('/api/environment-source-settings', process.env.E2E_API_URL);
  const updated = await fetch(sourcesUrl, { method: 'PUT', headers, body: JSON.stringify(sources) });
  if (!updated.ok) throw new Error(`Save environment package sources: HTTP ${updated.status}`);
  const response = await fetch(sourcesUrl, { headers });
  if (!response.ok) throw new Error(`Read environment package sources: HTTP ${response.status}`);
  const configured = await response.json();
  for (const [manager, preset] of Object.entries(sources)) {
    if (configured[manager] !== preset) throw new Error(`Package source read-back failed for ${manager}`);
    console.log(`Real E2E: ${manager}=${preset} verified`);
  }
}
