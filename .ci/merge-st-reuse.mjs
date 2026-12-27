// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import { documentationOnly } from './changed-paths.mjs';

export const ST_PROOF_ARTIFACT = 'st-pr-proof';
export const ST_PROOF_FILE = 'st-pr-proof.json';
export const ST_PROOF_SCHEMA_VERSION = 1;
const WORKFLOW_PATH = '.github/workflows/ci.yml';
const SHA_RE = /^[a-f\d]{40}$/iu;
const QUEUE_REF_RE = /^refs\/heads\/gh-readonly-queue\/.+\/pr-(\d+)-[a-f\d]+$/u;
const CONTROL_PATH_RE = /^(?:\.github\/workflows\/|\.ci\/|test\/support\/tagged\/)/u;
const MAX_PROOF_ZIP_BYTES = 64 * 1024;

export function parseQueuePrNumber(headRef) {
  if (typeof headRef !== 'string') return null;
  const match = QUEUE_REF_RE.exec(headRef);
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/**
 * Extract the single proof JSON file from a GitHub Actions artifact zip buffer.
 * Fails closed on multi-file archives, oversized payloads, or unexpected paths.
 */
export function extractProofFromZip(buffer) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (data.length < 22 || data.length > MAX_PROOF_ZIP_BYTES) {
    throw new Error(`unexpected proof zip size: ${data.length}`);
  }
  let eocdOffset = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i -= 1) {
    if (data.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('missing zip end-of-central-directory record');
  const totalEntries = data.readUInt16LE(eocdOffset + 10);
  const cdOffset = data.readUInt32LE(eocdOffset + 16);
  if (totalEntries !== 1) throw new Error(`expected 1 entry in proof zip, got ${totalEntries}`);
  if (cdOffset + 46 > data.length || data.readUInt32LE(cdOffset) !== 0x02014b50) {
    throw new Error('invalid zip central directory header');
  }
  const method = data.readUInt16LE(cdOffset + 10);
  const compressedSize = data.readUInt32LE(cdOffset + 20);
  const uncompressedSize = data.readUInt32LE(cdOffset + 24);
  const nameLen = data.readUInt16LE(cdOffset + 28);
  const extraLen = data.readUInt16LE(cdOffset + 30);
  const localOffset = data.readUInt32LE(cdOffset + 42);
  if (uncompressedSize > MAX_PROOF_ZIP_BYTES || compressedSize > MAX_PROOF_ZIP_BYTES) {
    throw new Error('proof zip entry exceeds size limit');
  }
  if (cdOffset + 46 + nameLen + extraLen > data.length) {
    throw new Error('truncated zip central directory entry');
  }
  const fileName = data.toString('utf8', cdOffset + 46, cdOffset + 46 + nameLen);
  if (fileName !== ST_PROOF_FILE) throw new Error(`unexpected file in proof zip: ${fileName}`);
  if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== 0x04034b50) {
    throw new Error('invalid zip local file header');
  }
  const localNameLen = data.readUInt16LE(localOffset + 26);
  const localExtraLen = data.readUInt16LE(localOffset + 28);
  const start = localOffset + 30 + localNameLen + localExtraLen;
  const end = start + compressedSize;
  if (end > data.length) throw new Error('truncated zip payload');
  const raw = data.subarray(start, end);
  const content = method === 0 ? raw : method === 8 ? inflateRawSync(raw, { maxOutputLength: MAX_PROOF_ZIP_BYTES }) : null;
  if (!content) throw new Error(`unsupported zip compression method: ${method}`);
  if (content.length !== uncompressedSize) throw new Error('proof zip entry size mismatch');
  return JSON.parse(content.toString('utf8'));
}

export function parseCommitParents(commitObject) {
  if (typeof commitObject !== 'string') return [];
  const parents = [];
  for (const line of commitObject.split(/\r?\n/u)) {
    if (!line) break;
    const match = /^parent ([a-f\d]{40})$/iu.exec(line);
    if (match) parents.push(match[1]);
  }
  return parents;
}

export function buildStProof({
  eventName,
  payload,
  runId,
  runAttempt,
  git = args => execFileSync('git', args, { encoding: 'utf8' }),
}) {
  if (eventName !== 'pull_request') return null;
  const prNumber = payload?.pull_request?.number;
  const prHeadSha = payload?.pull_request?.head?.sha;
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0 || typeof prHeadSha !== 'string' || !SHA_RE.test(prHeadSha)) {
    return null;
  }
  // Read parents directly from the commit object header so shallow (depth-1)
  // checkouts do not hide the two-parent PR merge topology.
  const [baseSha, mergedHead, ...extraParents] = parseCommitParents(git(['cat-file', '-p', 'HEAD']));
  if (!baseSha || !SHA_RE.test(baseSha) || mergedHead !== prHeadSha || extraParents.length) {
    return null;
  }
  const treeSha = git(['rev-parse', 'HEAD^{tree}']).trim();
  if (!SHA_RE.test(treeSha)) return null;
  return {
    schema_version: ST_PROOF_SCHEMA_VERSION,
    event: 'pull_request',
    workflow: WORKFLOW_PATH,
    full_st: true,
    pr_number: prNumber,
    pr_head_sha: prHeadSha,
    base_sha: baseSha,
    tree_sha: treeSha,
    run_id: String(runId ?? ''),
    run_attempt: String(runAttempt ?? ''),
  };
}

export function validateStProof(proof, { prNumber, prHeadSha, runId, runAttempt, candidateTreeSha }) {
  if (!proof || typeof proof !== 'object') return { ok: false, reason: 'missing proof object' };
  if (proof.schema_version !== ST_PROOF_SCHEMA_VERSION) return { ok: false, reason: `unsupported proof schema ${proof.schema_version}` };
  if (proof.event !== 'pull_request') return { ok: false, reason: `unexpected proof event ${proof.event}` };
  if (proof.workflow !== WORKFLOW_PATH) return { ok: false, reason: `unexpected proof workflow ${proof.workflow}` };
  if (proof.full_st !== true) return { ok: false, reason: 'PR proof does not certify full ST' };
  if (proof.pr_number !== prNumber) return { ok: false, reason: `proof PR ${proof.pr_number} does not match ${prNumber}` };
  if (proof.pr_head_sha !== prHeadSha) return { ok: false, reason: `proof head SHA does not match PR #${prNumber}` };
  if (String(proof.run_id) !== String(runId)) return { ok: false, reason: `proof run_id ${proof.run_id} does not match ${runId}` };
  if (String(proof.run_attempt) !== String(runAttempt)) return { ok: false, reason: `proof run_attempt ${proof.run_attempt} does not match ${runAttempt}` };
  if (proof.tree_sha !== candidateTreeSha) return { ok: false, reason: `proof tree ${String(proof.tree_sha).slice(0, 12)} does not match candidate tree ${candidateTreeSha.slice(0, 12)}` };
  return { ok: true };
}

async function githubJson(url, token, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status} for ${url}`);
  return response.json();
}

async function downloadArtifactZip(url, token, fetchImpl) {
  const first = await fetchImpl(url, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  let response = first;
  if (first.status >= 300 && first.status < 400) {
    const location = first.headers.get('location');
    if (!location) throw new Error('artifact redirect missing location header');
    response = await fetchImpl(location, { signal: AbortSignal.timeout(10_000) });
  }
  if (!response.ok) throw new Error(`artifact download failed with HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Decide whether a merge_group run may reuse a passing full-ST result from the
 * PR gate. Fails closed (returns `{ skip: false, reason }`) on every uncertainty.
 */
export async function canSkipMergeGroupSt({
  eventName,
  payload,
  paths,
  env = process.env,
  fetchImpl = globalThis.fetch,
  git = args => execFileSync('git', args, { encoding: 'utf8' }),
}) {
  if (eventName !== 'merge_group') return { skip: false, reason: 'not a merge_group event' };
  if (env.CI_MERGE_ST_REUSE_ENABLED === 'false') return { skip: false, reason: 'merge ST reuse disabled' };
  if (paths === null) return { skip: false, reason: 'merge_group diff unavailable' };
  if (documentationOnly(paths)) return { skip: false, reason: 'documentation-only merge_group' };
  if (paths.some(path => CONTROL_PATH_RE.test(path))) {
    return { skip: false, reason: 'merge_group modifies workflow or CI/ST harness files' };
  }
  const baseSha = payload?.merge_group?.base_sha;
  const headSha = payload?.merge_group?.head_sha;
  const headRef = payload?.merge_group?.head_ref;
  if (!SHA_RE.test(baseSha ?? '') || !SHA_RE.test(headSha ?? '')) {
    return { skip: false, reason: 'missing merge_group base_sha or head_sha' };
  }
  const prNumber = parseQueuePrNumber(headRef);
  if (!prNumber) return { skip: false, reason: `could not determine single PR number from ${headRef ?? 'missing head_ref'}` };
  const repo = env.GITHUB_REPOSITORY;
  const token = env.GITHUB_TOKEN;
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repo) || !token) {
    return { skip: false, reason: 'missing GITHUB_REPOSITORY or GITHUB_TOKEN for PR ST lookup' };
  }
  const apiBase = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/u, '');
  let candidateTreeSha;
  try {
    candidateTreeSha = git(['rev-parse', `${headSha}^{tree}`]).trim();
    if (!SHA_RE.test(candidateTreeSha)) return { skip: false, reason: 'invalid candidate tree SHA' };
  } catch (error) {
    return { skip: false, reason: `failed to resolve candidate tree SHA: ${error.message}` };
  }
  try {
    const pr = await githubJson(`${apiBase}/repos/${repo}/pulls/${prNumber}`, token, fetchImpl);
    const prHeadSha = pr?.head?.sha;
    if (pr?.number !== prNumber || !SHA_RE.test(prHeadSha ?? '')) {
      return { skip: false, reason: `PR #${prNumber} metadata mismatch` };
    }
    const runsResponse = await githubJson(
      `${apiBase}/repos/${repo}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${prHeadSha}&per_page=20`,
      token,
      fetchImpl,
    );
    const runs = (runsResponse?.workflow_runs ?? [])
      .filter(run =>
        run?.event === 'pull_request'
        && run?.head_sha === prHeadSha
        && run?.path === WORKFLOW_PATH
        && run?.status === 'completed')
      .sort((a, b) => String(b.run_started_at ?? b.created_at ?? '').localeCompare(String(a.run_started_at ?? a.created_at ?? '')) || (b.id ?? 0) - (a.id ?? 0));
    if (!runs.length) return { skip: false, reason: `no completed PR CI run found for PR #${prNumber} (${prHeadSha.slice(0, 12)})` };

    // Enforce the latest completed PR CI run: do not fall back to an older
    // green run if the newest run failed, was cancelled, or lacks a proof.
    const latestRun = runs[0];
    const jobsResponse = await githubJson(
      `${apiBase}/repos/${repo}/actions/runs/${latestRun.id}/jobs?per_page=100`,
      token,
      fetchImpl,
    );
    if ((jobsResponse?.total_count ?? 0) > 100) {
      return { skip: false, reason: `latest PR run ${latestRun.id} has more than 100 jobs` };
    }
    const stJobs = (jobsResponse?.jobs ?? []).filter(job => job?.name === 'ST');
    if (stJobs.length !== 1 || stJobs[0].status !== 'completed' || stJobs[0].conclusion !== 'success') {
      return {
        skip: false,
        reason: `latest PR run ${latestRun.id} ST job is ${stJobs.length === 1 ? `${stJobs[0].status}/${stJobs[0].conclusion}` : `ambiguous (${stJobs.length})`}`,
      };
    }
    const artifactsResponse = await githubJson(
      `${apiBase}/repos/${repo}/actions/runs/${latestRun.id}/artifacts?name=${ST_PROOF_ARTIFACT}`,
      token,
      fetchImpl,
    );
    const artifact = (artifactsResponse?.artifacts ?? []).find(item => item?.name === ST_PROOF_ARTIFACT && item?.expired === false);
    if (!artifact?.archive_download_url) {
      return { skip: false, reason: `latest PR run ${latestRun.id} has no unexpired ${ST_PROOF_ARTIFACT} artifact` };
    }
    const zip = await downloadArtifactZip(artifact.archive_download_url, token, fetchImpl);
    const proof = extractProofFromZip(zip);
    const verdict = validateStProof(proof, {
      prNumber,
      prHeadSha,
      runId: latestRun.id,
      runAttempt: latestRun.run_attempt,
      candidateTreeSha,
    });
    if (verdict.ok) {
      return {
        skip: true,
        reason: `reused full ST from PR #${prNumber} run ${latestRun.id} (tree ${candidateTreeSha.slice(0, 12)})`,
      };
    }
    return { skip: false, reason: verdict.reason };
  } catch (error) {
    return { skip: false, reason: `PR ST proof lookup failed: ${error.message}` };
  }
}
