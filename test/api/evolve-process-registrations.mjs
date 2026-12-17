// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { prepareResearchPython } from './research-python-runtime.mjs';
import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
export function registerEvolveProcessJourneys({test,before},group='protocol') {
const groups={
  protocol:['R2-BPY-008','R2-BPY-010','ST-EVOLVE-PARALLEL-STOP','ST-EVOLVE-STOP-AUTH','ST-EVOLVE-PROBE-INPUT',
    'ST-EVOLVE-PROBE-FLAT','ST-EVOLVE-PROBE-EMPTY','ST-EVOLVE-SANDBOX-REFUSAL','ST-EVOLVE-STREAM-CURSOR',
    'ST-EVOLVE-OUTCOME-ALGORITHM','ST-EVOLVE-OUTCOME-ENGINE','ST-EVOLVE-OUTCOME-STUB-CURSOR','ST-EVOLVE-OUTCOME-STUB-REASONS',
    'ST-EVOLVE-OUTCOME-HEARTBEAT','ST-EVOLVE-OUTCOME-INVALID-MODE','ST-EVOLVE-OUTCOME-MIXED-MEASURES',
    'ST-EVOLVE-OUTCOME-MISSING-EVALUATOR','ST-EVOLVE-OUTCOME-SERIAL-WORKERS','ST-EVOLVE-OUTCOME-JUDGE-CREDENTIAL',
    'ST-EVOLVE-GRADE-MEDIAN','ST-EVOLVE-GRADE-SPREAD','ST-EVOLVE-GRADE-ABSENT','ST-EVOLVE-GRADE-DAMAGED',
    'ST-EVOLVE-GRADE-SCALE','ST-EVOLVE-GRADE-SOURCE-EMPTY','ST-EVOLVE-GRADE-CREDENTIAL-ABSENT',
    'ST-EVOLVE-GRADE-PRIOR-INVALID','ST-EVOLVE-GRADE-NORMALIZATION-INVALID','ST-EVOLVE-GRADE-STOP-REASON'],
  research:['R2-DPY-001','R2-DPY-002','ST-IDEA-IMPORT-TREE','ST-IDEA-IMPORT-INTERRUPTED','ST-IDEA-IMPORT-MATERIALS',
    'ST-IDEA-IMPORT-COLLISION','ST-IDEA-PARALLEL-ADMISSION','ST-IDEA-DELETE-ACTIVE','ST-IDEA-TOKEN-TERMINAL',
    'ST-IDEA-PROJECTION-BACKFILL','ST-IDEA-PROJECTION-STALE','ST-IDEA-PROJECTION-IO',
    'ST-IDEA-ROUND-TERMINAL','ST-IDEA-END-TERMINAL','ST-IDEA-ORPHAN-CHECKPOINT','ST-IDEA-IMPORT-OWNER',
    'ST-IDEA-IMPORT-LEGACY-NODES','ST-IDEA-WEIGHTS-ADMISSION','ST-IDEA-MATERIAL-CHARACTER-BOUND',
    'ST-IDEA-PROJECTION-NONOBJECT','ST-IDEA-VIEW-AUTH','ST-IDEA-DEFAULTS-RESTART','ST-IDEA-MODEL-ADMISSION',
    'ST-IDEA-BLANK-OBJECTIVE','ST-IDEA-HISTORY-CHRONOLOGY','ST-IDEA-EXPORT-LIVE-REVISION',
    'ST-IDEA-TERMINAL-EVENT-REPLAY','ST-IDEA-IMPORT-DUPLICATE-NODE','ST-IDEA-UNKNOWN-OPERATION',
    'ST-IDEA-RESTORE-OBJECTIVE-LIMIT','ST-IDEA-RESTORE-UNIQUE-ROOT','ST-IDEA-RESTORE-SCORE-TYPE',
    'ST-IDEA-RESTORE-NODE-DEPTH','ST-IDEA-RESTORE-NULL-MATERIALS','ST-IDEA-RESTORE-TERMINAL-USAGE',
    'ST-IDEA-RESTORE-DAMAGED-SIBLING','ST-IDEA-RESTORE-IDLE-DELETE',
    'ST-IDEA-LEGACY-GRAPH','ST-IDEA-LEGACY-COMPACT','ST-IDEA-LEGACY-NODE','ST-IDEA-LEGACY-PENDING',
    'ST-IDEA-LEGACY-CONSTRAINTS','ST-IDEA-LEGACY-FULL','ST-IDEA-LEGACY-RESULTS','ST-IDEA-LEGACY-CURRENT',
    'ST-IDEA-LEGACY-LEASE','ST-IDEA-LEGACY-VIEW-VALIDATION','ST-IDEA-LEGACY-INTEGRITY','ST-IDEA-LEGACY-DAMAGE',
    'ST-IDEA-LEGACY-DELETE','ST-IDEA-LEGACY-READONLY','ST-IDEA-LEGACY-EMPTY','ST-IDEA-LEGACY-DELETE-AUTH'],
};
assert.ok(groups[group]);
const execute = promisify(execFile);
let python;
before(async () => { python = await prepareResearchPython('evolve', process.env.SCIENCE_ST_EVOLVE_PYTHON, ['test', 'candidates'], []); }, { timeout: 300000 });
for (const [id, purpose] of Object.entries({
  'R2-BPY-008': 'real PUCT HTTP stream rejects a duplicate identity and releases it after completion',
  'R2-BPY-010': 'real PUCT HTTP budget and user stops preserve the first cause and held-out branch',
  'ST-EVOLVE-PARALLEL-STOP': 'stopping one real PUCT search leaves its concurrent peer running and able to publish a result',
  'ST-EVOLVE-STOP-AUTH': 'requests without the internal token cannot stop an active real PUCT search',
  'ST-EVOLVE-PROBE-INPUT': 'the real probe carries rubric and source evidence into both evaluations',
  'ST-EVOLVE-PROBE-FLAT': 'the real probe flags a judge that cannot distinguish the two inputs',
  'ST-EVOLVE-PROBE-EMPTY': 'an empty starting point fails without opening a model request',
  'ST-EVOLVE-SANDBOX-REFUSAL': 'rejecting a run without candidate isolation leaves the real search identity retryable',
  'ST-EVOLVE-STREAM-CURSOR': 'unsupported PUCT resume streams a terminal refusal beyond the saved cursor with no candidate replay',
  'ST-EVOLVE-OUTCOME-ALGORITHM': 'algorithm refusal leaves the same identity usable for a registered algorithm',
  'ST-EVOLVE-OUTCOME-ENGINE': 'engine refusal opens no model request and the same identity works using a real engine',
  'ST-EVOLVE-OUTCOME-STUB-CURSOR': 'the deterministic engine carries an external cursor and worker ownership in NDJSON',
  'ST-EVOLVE-OUTCOME-STUB-REASONS': 'the shipped deterministic engine keeps the baseline and separates invalid output from a veto',
  'ST-EVOLVE-OUTCOME-HEARTBEAT': 'a waiting model sends a real stream heartbeat without consuming an event sequence',
  'ST-EVOLVE-OUTCOME-INVALID-MODE': 'an invalid worker mode emits a terminal failure and corrected retry succeeds',
  'ST-EVOLVE-OUTCOME-MIXED-MEASURES': 'mixed measurement modes fail before seeding or generation',
  'ST-EVOLVE-OUTCOME-MISSING-EVALUATOR': 'a scripted run without an evaluator fails before generation and recovers after correction',
  'ST-EVOLVE-OUTCOME-SERIAL-WORKERS': 'serial evolution explains ignored workers while only one worker generates candidates',
  'ST-EVOLVE-OUTCOME-JUDGE-CREDENTIAL': 'the real judged run routes judge authorization separately from mutation',
  'ST-EVOLVE-GRADE-MEDIAN': 'grading repeats contribute to the median through an actual model protocol',
  'ST-EVOLVE-GRADE-SPREAD': 'unstable grading gives a specific diagnostic before evaluating the damaged copy',
  'ST-EVOLVE-GRADE-ABSENT': 'unusable grades do not become numeric zeroes for the starting point',
  'ST-EVOLVE-GRADE-DAMAGED': 'an ungraded damaged copy remains unknown while the valid baseline retains its score',
  'ST-EVOLVE-GRADE-SCALE': 'the nondefault grade range clamps outlying model scores before normalization',
  'ST-EVOLVE-GRADE-SOURCE-EMPTY': 'blank source materials omit the heading and only the gate requests grading',
  'ST-EVOLVE-GRADE-CREDENTIAL-ABSENT': 'missing judge authorization refuses a run without borrowing mutator authorization',
  'ST-EVOLVE-GRADE-PRIOR-INVALID': 'an invalid prior refuses to start or request a model',
  'ST-EVOLVE-GRADE-NORMALIZATION-INVALID': 'unsupported normalization is diagnosed before contacting the actual judge',
  'ST-EVOLVE-GRADE-STOP-REASON': 'a rejected stop request leaves a live search active until a valid correction',
  'R2-DPY-001': 'research pause and end survive an actual killed service and startup recovery',
  'R2-DPY-002': 'actual research SSE subscribers and reconnect converge through independent revisions',
  'ST-IDEA-IMPORT-TREE': 'research imports refuse disconnected parent graphs and rebuild cached children',
  'ST-IDEA-IMPORT-INTERRUPTED': 'restoring a live research stops old activities without dispatch after restart',
  'ST-IDEA-IMPORT-MATERIALS': 'opt-in archive readback retains Unicode research materials across restart',
  'ST-IDEA-IMPORT-COLLISION': 'a duplicate import cannot replace existing research after a restart',
  'ST-IDEA-PARALLEL-ADMISSION': 'the real sidecar refuses a second research in the same session and admits its sibling',
  'ST-IDEA-DELETE-ACTIVE': 'deleting active research removes the session projection without deleting sibling research',
  'ST-IDEA-TOKEN-TERMINAL': 'exhausted token budget remains terminal across restart and control commands',
  'ST-IDEA-PROJECTION-BACKFILL': 'restart rebuilds a missing summary while list fallback leaves the document unchanged',
  'ST-IDEA-PROJECTION-STALE': 'a replaced research invalidates a stale summary and startup refreshes its marker',
  'ST-IDEA-PROJECTION-IO': 'a blocked projection write leaves the original tree durable and repairable after restart',
  'ST-IDEA-ROUND-TERMINAL': 'a spent round budget with no pending work refuses to resume without advancing the archive revision',
  'ST-IDEA-END-TERMINAL': 'ending paused research advances the archive revision once and never opens a new model request',
  'ST-IDEA-ORPHAN-CHECKPOINT': 'an abrupt Idea Tree stop without user intent becomes one interrupted checkpoint at boot',
  'ST-IDEA-IMPORT-OWNER': 'archive import assigns destination ownership and starts the revision anew',
  'ST-IDEA-IMPORT-LEGACY-NODES': 'legacy node projections are normalized without losing scientific content',
  'ST-IDEA-WEIGHTS-ADMISSION': 'invalid weights leave the research id available for a durable corrected run',
  'ST-IDEA-MATERIAL-CHARACTER-BOUND': 'archive import enforces characters and retains all accepted multibyte material',
  'ST-IDEA-PROJECTION-NONOBJECT': 'a nonobject projection is treated as a cache miss and rebuilt at boot',
  'ST-IDEA-VIEW-AUTH': 'private material and events require the real sidecar token without changing the archive',
  'ST-IDEA-DEFAULTS-RESTART': 'the actual research service returns the same published prompt and criterion defaults after restart',
  'ST-IDEA-MODEL-ADMISSION': 'missing model access leaves no durable research and the same ID can be started with corrected credentials',
  'ST-IDEA-BLANK-OBJECTIVE': 'an empty objective is refused and the later valid request returns a generated ID and initial tree',
  'ST-IDEA-HISTORY-CHRONOLOGY': 'research history retains creation order across a later terminal write and a service restart',
  'ST-IDEA-EXPORT-LIVE-REVISION': 'research archive revisions distinguish active and durably paused checkpoints across restart',
  'ST-IDEA-TERMINAL-EVENT-REPLAY': 'reconnecting to ended research reads one compact final frame and no new model call',
  'ST-IDEA-IMPORT-DUPLICATE-NODE': 'duplicate research node identity prevents publication until the archive is corrected',
  'ST-IDEA-UNKNOWN-OPERATION': 'an unsupported command leaves the existing research document untouched and readable',
  'ST-IDEA-RESTORE-OBJECTIVE-LIMIT': 'the objective character limit rejects oversize and preserves the accepted Unicode boundary after restart',
  'ST-IDEA-RESTORE-UNIQUE-ROOT': 'two roots cannot publish an archive or projection and a corrected tree imports',
  'ST-IDEA-RESTORE-SCORE-TYPE': 'a boolean score is refused and numeric zero survives restart',
  'ST-IDEA-RESTORE-NODE-DEPTH': 'negative node depth prevents publication until the tree is corrected',
  'ST-IDEA-RESTORE-NULL-MATERIALS': 'a legacy null materials field becomes empty text visible on explicit archive read',
  'ST-IDEA-RESTORE-TERMINAL-USAGE': 'a completed snapshot retains partial usage and reason through restart',
  'ST-IDEA-RESTORE-DAMAGED-SIBLING': 'a damaged document does not prevent startup reconciliation of a healthy sibling',
  'ST-IDEA-RESTORE-IDLE-DELETE': 'repeat cleanup of idle histories removes their projections and retains a sibling session',
  'ST-IDEA-LEGACY-GRAPH': 'legacy graphs retain derived parent links and declared sibling order',
  'ST-IDEA-LEGACY-COMPACT': 'legacy compact Markdown preserves hierarchy and Unicode scientific observations',
  'ST-IDEA-LEGACY-NODE': 'a legacy node links to its own persisted execution checkpoint and frozen executor',
  'ST-IDEA-LEGACY-PENDING': 'a legacy pending view retains the eligible leaf and its outstanding propagation gate',
  'ST-IDEA-LEGACY-CONSTRAINTS': 'legacy constraints retain exact versioned inputs and scored leaves',
  'ST-IDEA-LEGACY-FULL': 'legacy public full views agree while leaving their internal ledgers private',
  'ST-IDEA-LEGACY-RESULTS': 'execution and verified result histories retain separate identifiers and receipts',
  'ST-IDEA-LEGACY-CURRENT': 'still-running legacy work stays selected above a newer idle tree',
  'ST-IDEA-LEGACY-LEASE': 'concurrent legacy reads settle an expired lease once and persist the outcome',
  'ST-IDEA-LEGACY-VIEW-VALIDATION': 'an unsupported legacy view leaves the saved tree available to corrected readers',
  'ST-IDEA-LEGACY-INTEGRITY': 'legacy integrity diagnostics identify the exact damaged parent link and active execution',
  'ST-IDEA-LEGACY-DAMAGE': 'a legacy corrupt file affects only its own session and recovers on repair',
  'ST-IDEA-LEGACY-DELETE': 'legacy deletion clears historical receipts once and preserves a separate project',
  'ST-IDEA-LEGACY-READONLY': 'attempting to expand a historical tree reports the read-only gate and preserves its bytes',
  'ST-IDEA-LEGACY-EMPTY': 'empty legacy reads return empty results without allocating state on disk',
  'ST-IDEA-LEGACY-DELETE-AUTH': 'an unauthorized legacy deletion leaves its persisted history readable',
})) if(groups[group].includes(id)) test(`${id} ${purpose}`, { timeout: 360000 }, async () => {
  let output;
  try { output = await execute(python, [fileURLToPath(new URL('./evolve-process-journey.py', import.meta.url)), '--case', id], { timeout: 350000, maxBuffer: 1024 * 1024 }); }
  catch (error) { output = error; }
  const report = output.stdout?.trim() ? JSON.parse(output.stdout.trim()) : { id, status: 'BLOCKED', error: output.message };
  if (process.env.SCIENCE_ST_JOURNEY_REPORT) appendFileSync(process.env.SCIENCE_ST_JOURNEY_REPORT, JSON.stringify(report) + '\n');
  assert.equal(report.status, 'PASS', JSON.stringify(report, null, 2));
});

}
