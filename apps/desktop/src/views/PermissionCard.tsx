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

import { normalizePermissionDescription, type PermissionDescription } from "@sciencediscovery/schema";

import type { PermissionDecision, PermissionRequest } from "../api/types.js";
import { formatPermissionRequest } from "../permission-summary.js";
import { formatStamp, TEXT } from "../text.js";

/** The three answers, in the order the server ranks them: least to most.
 *
 * The label is read when a card renders, not when this module loads. `TEXT` is
 * a proxy over the language store, so a string captured here at import time
 * would stay in the language the app started in — the buttons would keep
 * saying 仅允许一次 after the interface had been switched to English. */
const DECISIONS: Array<{ decision: PermissionDecision; label: () => string; tone: "danger" | "secondary" }> = [
  { decision: "allow_once", label: () => TEXT.permission.allowOnce, tone: "secondary" },
  { decision: "allow_matching", label: () => TEXT.permission.allowMatching, tone: "secondary" },
  { decision: "deny", label: () => TEXT.permission.deny, tone: "danger" },
];

/**
 * A directory grant is never auto-approved (the store excludes the action the
 * way it excludes `direct_code`), so "allow matching" cannot promise anything
 * beyond "allow once": there is no later card it could skip. Offering it next
 * to the card's own sentence "本次批准不修改任何全局设置" would show a button
 * this consent flow cannot honour, so the directory card keeps the two answers
 * that exist — the same shape the read-write option is ruled out in.
 */
function decisionsFor(action: PermissionRequest["action"]): typeof DECISIONS {
  return action === "directory" ? DECISIONS.filter((entry) => entry.decision !== "allow_matching") : DECISIONS;
}

const sourceNames = new Map([
  ["arxiv", "arXiv"], ["biorxiv", "bioRxiv"], ["chembl", "ChEMBL"], ["clinvar", "ClinVar"],
  ["ensembl", "Ensembl"], ["europe-pmc", "Europe PMC"], ["geo", "GEO"], ["llm-wiki", "LLM Wiki"],
  ["medrxiv", "medRxiv"], ["pdb", "PDB"], ["pubmed", "PubMed"], ["reactome", "Reactome"], ["uniprot", "UniProt"],
]);

function PtcPermission({ description, count }: {
  description: Extract<PermissionDescription, { kind: "ptc" }>;
  count: string | undefined;
}) {
  const { command, cwd, sandbox, subagentId, tools, truncated } = description;
  const labels = TEXT.permission.ptc;
  const groups = new Map<string, string[]>();
  for (const key of tools) {
    const source = key.slice(0, key.indexOf(":"));
    const group = groups.get(source);
    if (group) group.push(key);
    else groups.set(source, [key]);
  }
  const names = [...groups.keys()].slice(0, 3).map(id => sourceNames.get(id) ?? id);
  return (
    <div className="ptc-permission">
      <h4>
        {count && <span className="permission-count">{count}</span>}
        {labels.question}
      </h4>
      <div>{labels.scope(names, groups.size)}</div>
      <div>{sandbox === "none" ? labels.directNotice : labels.sandboxNotice}</div>
      <details>
        <summary>{labels.details(tools.length)}</summary>
        <div className="ptc-scope">
          <div>{sandbox === "none" ? labels.directPolicy : labels.sandboxPolicy}</div>
          <dl>
            {subagentId && <><dt>{labels.subagent}</dt><dd>{subagentId}</dd></>}
            {cwd && <><dt>{labels.cwd}</dt><dd><code>{cwd}</code></dd></>}
            <dt>{labels.command(Boolean(truncated))}</dt>
            <dd><code>{command}</code></dd>
          </dl>
          <dl>
            {[...groups].map(([id, keys]) => (
              <div key={id}>
                <dt>{sourceNames.get(id) ?? id}</dt>
                <dd>{keys.map((key, index) => <code key={index}>{key}</code>)}</dd>
              </div>
            ))}
          </dl>
        </div>
      </details>
    </div>
  );
}

/**
 * A decision the run is waiting on.
 *
 * Rendered only while the request is pending: once it has an answer the card is
 * gone, because the tool card below it already says what happened and a settled
 * authorization is not something to keep re-reading. A request that is still
 * pending when the run has ended keeps its card — the question was asked, and
 * dropping it silently would leave the transcript claiming a decision that
 * never came — but its buttons are disabled, since nothing is left to unblock.
 */
export function PermissionCard({
  busy,
  count,
  interactive,
  onDecision,
  request,
}: {
  /** A decision for this request, or for a sibling an `allow_matching` answer
   *  would cover, is already in flight. */
  busy: boolean;
  /** Where this ask sits in the turn's own sequence, 1-based. Only the second
   *  and later asks say so: a first card is not news, and a repeated one is the
   *  thing the reader could not tell apart (#1599). */
  count?: number;
  interactive: boolean;
  onDecision: (request: PermissionRequest, decision: PermissionDecision) => void;
  request: PermissionRequest;
}) {
  if (request.state !== "pending" && request.state !== "expired") return null;
  // An expired question keeps its card but answers to nothing: the wait ran out,
  // the run that asked is gone, and the server refuses a late decision. The card
  // stays as the record that the question was asked (#1765).
  const expired = request.state === "expired";
  const description = request.description?.kind === "ptc" ? normalizePermissionDescription(request.description) : undefined;
  const asked = count === undefined || count < 2 ? undefined : TEXT.permission.requestCount(count);
  return (
    <article className={expired ? "permission-card permission-card-expired" : "permission-card"}>
      <div className="permission-body">
        <details className="permission-details">
          <summary className="permission-eyebrow" title={TEXT.permission.details}>
            {expired ? TEXT.permission.expiredEyebrow : TEXT.permission.authorizationTitle}
          </summary>
          <dl>
            <dt>{TEXT.permission.action}</dt>
            <dd>
              <code>{request.action}</code>
            </dd>
            <dt>{TEXT.permission.resource}</dt>
            <dd>
              <code>{request.resource}</code>
            </dd>
            <dt>{TEXT.permission.requested}</dt>
            <dd>{formatStamp(request.createdAt)}</dd>
            {request.toolCallId === undefined ? null : (
              <>
                <dt>{TEXT.permission.toolCall}</dt>
                <dd>
                  <code>{request.toolCallId}</code>
                </dd>
              </>
            )}
          </dl>
        </details>
        {/* The sentence comes from the request's structured description, composed
            in the language in force; a direct-host command keeps its newlines. */}
        {description?.kind === "ptc" ? (
          <PtcPermission key={request.id} description={description} count={asked} />
        ) : (
          <h4 style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
            {asked === undefined ? null : <span className="permission-count">{asked}</span>}
            {formatPermissionRequest(request)}
          </h4>
        )}
        <code>{request.resource}</code>
        {expired ? (
          <p className="permission-wait">{TEXT.permission.expiredNote}</p>
        ) : null}
      </div>
      <div className="permission-actions">
        {decisionsFor(request.action).map((entry) => (
          <button
            className={`${entry.tone}-button`}
            disabled={expired || busy || !interactive}
            key={entry.decision}
            onClick={() => onDecision(request, entry.decision)}
            type="button"
          >
            {entry.label()}
          </button>
        ))}
      </div>
    </article>
  );
}

/**
 * The refusals this turn already made, as one folded line.
 *
 * A decided card used to disappear, so the transcript kept no record of how many
 * times the reader had said no, and the next ask looked exactly like the first
 * one (#1599). This line is the record, not another question: on the native
 * permission-runtime path a capability refused for the turn is refused by the
 * engine from then on — until a later allow in the same run starts it clean
 * (`packages/governance/src/permission-runtime.ts`) — so no card comes back for
 * it there and nothing here offers the three buttons again. A JiuwenSwarm
 * approval question reaches the store directly and does not enter that record, so
 * whether it asks again is JiuwenSwarm's own rule.
 */
export function RefusedPermissionRow({ requests }: { requests: PermissionRequest[] }) {
  if (requests.length === 0) return null;
  return (
    <details className="permission-refused">
      <summary>{TEXT.permission.refusedThisTurn(requests.length)}</summary>
      <ul className="permission-refused-list">
        {requests.map((request) => (
          <li key={request.id}>
            {formatPermissionRequest(request)}
            <code>{request.resource}</code>
          </li>
        ))}
      </ul>
    </details>
  );
}
