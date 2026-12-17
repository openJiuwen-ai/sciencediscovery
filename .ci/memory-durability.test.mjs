// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/** Actual CLI-launched memory sidecar, HTTP requests and restart/disk input.
 * SCIENCE_ST_MEMORY_PYTHON must name a prepared memory service interpreter.
 */
import assert from 'node:assert/strict';
import { prepareResearchPython } from '../test/api/research-python-runtime.mjs';
import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createTest } from '../test/support/tagged/compat.mjs';
const { test, before } = createTest(import.meta.url, { tags: ['category:st', 'tier:l2', 'os:linux', 'arch:amd64', 'arch:arm64', 'model:none', 'sandbox:none', 'status:reviewed'] });
const execute = promisify(execFile);
let python;
before(async () => { python = await prepareResearchPython('memory-graph', process.env.SCIENCE_ST_MEMORY_PYTHON, ['test'], []); }, { timeout: 300000 });
for (const [id, purpose] of Object.entries({
  'R2-BPY-014': 'repair torn UTF8 journal through a real process restart and append',
  'R2-BPY-015': 'unavailable selected Neo4j never pollutes local history',
  'R2-BPY-016': 'real query cap returns 503 while authenticated ping remains healthy',
  'R2-DPY-003': 'terminal-first metadata persists immediately and after restart',
  'ST-MG-SEARCH-CURSOR': 'a restarted graph ignores stale search events and applies only the new receipt',
  'ST-MG-SEARCH-WINDOW': 'truncating candidates removes dangling expansion edges without altering the stored search',
  'ST-MG-SEARCH-ELECTION': 'a new elected candidate replaces the prior edge after restart and preserves prior candidates',
  'ST-MG-SEARCH-PROJECTION': 'the full search and archive retain failed candidates omitted from the session graph',
  'ST-MG-ARCHIVE-DB-IDENTITY': 'different catalogs with the same record identifier remain separate across import and restart',
  'ST-MG-ARCHIVE-VALIDATE-THEN-WRITE': 'archive validation reserves nothing and cannot overwrite a later write to the target',
  'ST-MG-ARCHIVE-SCOPE': 'a node outside the declared snapshot scope rejects the whole import',
  'ST-MG-ARCHIVE-PROPERTY': 'an internal import marker is rejected before write and a corrected archive can be imported',
  'ST-MG-ARCHIVE-DISCARD': 'retrying discard after restart keeps its linked published sibling and removes the expired edge',
  'ST-MG-ARCHIVE-CONCURRENCY': 'concurrent imports into one empty scope publish only the winning graph across restart',
  'ST-MG-PACKAGE-DUPLICATE-KEY': 'duplicate archive keys leave no rows and a corrected cross-reference can be imported',
  'ST-MG-PACKAGE-DUPLICATE-IDENTITY': 'distinct archive keys cannot mask a duplicate persisted node identity',
  'ST-MG-PACKAGE-PROPERTY-SHAPE': 'nested node properties reject atomically while scalar arrays survive restart',
  'ST-MG-PACKAGE-EDGE-PROPERTY': 'reserved relationship properties fail preflight and import before a corrected edge is stored',
  'ST-MG-PACKAGE-DANGLING-EDGE': 'an already stored node outside the package cannot satisfy its dangling relationship',
  'ST-MG-PACKAGE-EDGE-VOCABULARY': 'relationship case is validated before a corrected request can be committed',
  'ST-MG-PACKAGE-MIXED-OCCUPANCY': 'one occupied target in a multi-session import prevents writes to the empty sibling',
  'ST-MG-PACKAGE-EXPORT-BOUNDARY': 'cross-scope relationships export only with both endpoint scopes and keep their stored metadata',
  'ST-MG-PACKAGE-REPEATED-SCOPES': 'duplicate Session scopes are normalized at the actual package boundary',
  'ST-MG-PACKAGE-VALIDATE-AVAILABILITY': 'package preflight distinguishes bad data from an unavailable backend and recovers with no staging effects',
  'ST-MG-EVIDENCE-DELETE': 'deleting evidence requires the owning scope and leaves its shared source and sibling intact',
  'ST-MG-EVIDENCE-WRITE-PDF': 'an observed PDF retains its extraction edge and Unicode evidence across two process restarts',
  'ST-MG-EVIDENCE-WRITE-TYPE': 'the persisted media type controls PDF eligibility independently of the source filename',
  'ST-MG-EVIDENCE-WRITE-LATE-UPLOAD': 'replaying a refused declaration once the source file is mirrored creates its first evidence',
  'ST-MG-EVIDENCE-WRITE-SCOPE': 'a full body in one session cannot supply evidence for a same-URL snippet in a different session',
  'ST-MG-EVIDENCE-WRITE-WEB-REPAIR': 'a later full body allows normalized evidence creation after a prior snippet refusal and restart',
  'ST-MG-EVIDENCE-WRITE-WIKI': 'a restarted graph resolves an opaque wiki path and records the page URL on the evidence edge',
  'ST-MG-EVIDENCE-WRITE-MIXED': 'mixed and empty source declarations leave the stored graph unchanged and allow a corrected write',
  'ST-MG-EVIDENCE-WRITE-REPEAT': 'repeating a paper declaration creates two distinct durable evidence nodes for one normalized source',
  'ST-MG-EVIDENCE-WRITE-CONCURRENT': 'two simultaneous extracts retain their own IDs and page locators after process restart',
  'ST-MG-LOG-DESTINATION': 'the real graph service logs Unicode request correlation to its configured operational directory',
  'ST-MG-LOG-THRESHOLD': 'the sidecar log threshold overrides the global setting while graph observations still persist',
  'ST-MG-LOG-REDACTION': 'an actual graph query is logged while synthetic credential fields are redacted',
  'ST-MG-LOG-FALLBACK': 'an occupied log directory sends service records to stderr and normal file logging returns after restart',
  'ST-MG-LOG-ROLLOVER': 'real graph request markers rotate in order and remain limited to two backups',
  'ST-MG-LOG-LIMITS': 'malformed limits use default file logging while real graph writes succeed',
  'ST-MG-LOG-RESTART': 'the next graph process appends request records to the same operational file',
  'ST-MG-MATCH-MODES': 'all-term and any-term matches use different recall within the same session',
  'ST-MG-ARTIFACT-PROVENANCE': 'reopened artifact provenance points to the consumed revision after a newer revision exists',
  'ST-MG-UPLOAD-BEFORE-GOAL': 'a late goal connects only its own earlier source files after a restart',
  'ST-MG-UPLOAD-AFTER-GOAL': 'an upload feeds an existing goal restored from the journal',
  'ST-MG-UPLOAD-OVERWRITE': 'an overwritten upload preserves its first timestamp and known type with newer bytes',
  'ST-MG-GOAL-REPLAY': 'replaying the first dialogue after a restart preserves the original goal and feeds edge',
  'ST-MG-CLEANUP-PROJECT-REOPEN': 'project cleanup removes the prior soft-deleted revision and preserves a foreign project',
  'ST-MG-CHAIN-DELETE': 'deleting evidence removes its reachable chain while the source survives restart',
  'ST-MG-QUERY-SCOPE-SPINE': 'a reopened scope yields ordered children, actual topology and product metadata',
  'ST-MG-QUERY-SCOPE-EMPTY': 'a reopened scope with no children is healthy and expands to an empty graph',
  'ST-MG-QUERY-SCOPE-REGULAR-TASK': 'a regular Task cannot open as a subagent scope',
  'ST-MG-QUERY-SCOPE-FOREIGN': 'scope expansion omits foreign children and their products after reopen',
  'ST-MG-QUERY-GROUP-ARTIFACT-REVISIONS': 'a folded artifact aggregate keeps both revisions and their child attribution',
  'ST-MG-QUERY-GROUP-SHARED-PRODUCT': 'two children retain separate attributions to a single shared product',
  'ST-MG-QUERY-GROUP-CLEANUP': 'a group vanishes when its session is cleaned up and the sidecar reopens',
  'ST-MG-QUERY-NODE-CAP': 'a node-label query returns exactly the newest 500 records when truncated',
  'ST-MG-QUERY-NODE-MIXED-ORDER': 'duplicate requested labels preserve one globally timestamp-ordered result',
  'ST-MG-QUERY-EDGE-SCOPE': 'scoped edge filtering requires both endpoints in the requested session',
  'ST-MG-QUERY-EDGE-REVISIONS': 'edge filtering keeps durable artifact versions and deduplicates the middle endpoint',
  'ST-MG-TRACE-TERMINAL-START': 'a persisted goal is already the trace terminal before following any edges',
  'ST-MG-TRACE-FIRST-HOP-TARGET': 'a custom Code terminal stops the trace before nonterminal alternatives on that hop',
  'ST-MG-TRACE-RETRY-WITH-BUDGET': 'increasing the trace hop budget reaches the persisted goal after an explicit truncation',
  'ST-MG-TRACE-ONLY-UPSTREAM': 'a valid downstream citation chain cannot satisfy an upstream verification trace',
  'ST-MG-TRACE-FOREIGN-STEP': 'a foreign intermediate tool breaks a scoped trace while the unrestricted trace reaches it',
  'ST-MG-TRACE-SHARED-PAPER': 'a persisted Paper remains resolvable as a shared terminal in another session',
  'ST-MG-TRACE-FOREIGN-START': 'a private task is absent as a trace start outside its own session',
  'ST-MG-TRACE-BROKEN-PREFIX': 'a broken trace retains the durable evidence and source prefix and names where it stopped',
  'ST-MG-BUTTON-CODE-OUTPUTS': 'code output expansion keeps all versions it produced without a sibling output',
  'ST-MG-BUTTON-CODE-PRODUCER': 'code can reach its producing tool without an unrelated research goal',
  'ST-MG-CITATION-BATCH-RETRY': 'a mixed stale citation rejects the batch and a corrected claim writes one support',
  'ST-MG-CITATION-FILE-ALIASES': 'two source-file aliases preserve distinct chip labels and share one durable graph edge',
  'ST-MG-CITATION-LATEST-ARTIFACT': 'a missing artifact alias revision resolves to the latest durable version',
  'ST-MG-REPORT-DEFERRED-REVISION': 'a previously declared claim links only to the report version that later arrives',
  'ST-MG-REPORT-CLAIM-VALIDATION': 'a missing claim prevents linking a valid sibling until the link request is corrected',
  'ST-MG-REPORT-REPLAY': 'replaying an ordered batch under a new ordering after restart keeps one edge per claim',
  'ST-MG-WEB-URL-NORMALIZATION': 'an actual fetch appends a body to one persisted canonical URL despite the initial tracking URL',
  'ST-MG-WEB-WIKI-IDENTITY': 'a wiki fetch adds its identity to a URL-only page and both persisted lookup forms resolve',
  'ST-MG-WEB-SNIPPET-REPLAY': 'a snippet-only observation after restart does not erase a stored body address',
  'ST-MG-WEB-BODY-REPLACEMENT': 'a later full body replaces the hash without creating a new page identity',
  'ST-MG-WEB-CLEANUP-SCOPE': 'session cleanup of one page keeps another session’s body at the same URL',
  'ST-MG-WEB-OUTAGE': 'the content lookup distinguishes a missing page from an outage and reads the original hash after restart',
  'ST-MG-WEB-KEYLESS-PRODUCTS': 'unidentifiable products create no nodes while the valid result and tool call persist',
  'ST-MG-WEB-SUBAGENT-PRODUCER': 'a real subagent child call records its page and both graph relationships survive restart',
  'ST-MG-SUBAGENT-FINISH-IDENTITY': 'a terminal update after reopen fills the summary and keeps the original scope identity',
  'ST-MG-SUBAGENT-RUNNING-REPLAY': 'a replayed start after reopen adds no duplicate scope and keeps the original ordering',
})) {
  test(`${id} ${purpose}`, { timeout: 120_000 }, async () => {
    let result;
    try { result = await execute(python, [fileURLToPath(new URL('../test/api/memory-durability-journey.py', import.meta.url)), '--case', id], { timeout: 110_000, maxBuffer: 512 * 1024 }); }
    catch (error) { result = error; }
    const report = result.stdout?.trim() ? JSON.parse(result.stdout.trim()) : { id, status: 'BLOCKED', error: result.message, steps: [] };
    if (process.env.SCIENCE_ST_JOURNEY_REPORT) appendFileSync(process.env.SCIENCE_ST_JOURNEY_REPORT, JSON.stringify(report) + '\n');
    assert.equal(report.status, 'PASS', JSON.stringify(report, null, 2));
    assert.ok(report.steps.length > 1);
  });
}
