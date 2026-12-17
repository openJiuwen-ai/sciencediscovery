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

import {
  FEEDBACK_FOLLOW_UP_PATH,
  FEEDBACK_MAIN_ISSUE_MARKER,
  FEEDBACK_MAIN_ISSUE_PATTERN,
  FEEDBACK_MAX_BYTES,
  FEEDBACK_PUBLIC_NOTE_MAX_BYTES,
  FEEDBACK_PUBLIC_NOTES_MAX_BYTES,
  FEEDBACK_PUBLIC_NOTE_MARKER,
  FEEDBACK_STATUS_MAX_RESULT,
  FEEDBACK_STATUS_PATH,
  generateReceipt,
  isValidReceipt,
  validateFeedbackFollowUp,
  validateFeedbackSubmission,
  type FeedbackFollowUpSubmission,
  type FeedbackPublicNote,
  type FeedbackStatus,
  type FeedbackSubmission,
} from "@sciencediscovery/operational-logging/feedback";
import {
  createIssue,
  createIssueComment,
  deleteFeedbackImage,
  followUpCommentBody,
  getIssue,
  listIssueComments,
  uploadFeedbackImage,
  GitHubIssueError,
  type IssueCommentSnapshot,
} from "./github.js";
import type { CoordinationNamespace, CoordinatedFollowUp, CoordinatedSubmission } from "./coordinator.js";
export { FeedbackCoordinator } from "./coordinator.js";

// ---------------------------------------------------------------------------
// The Worker shares every wire constant and validation rule with the client
// through @sciencediscovery/operational-logging/feedback, so the two ends never
// drift on the contract.
// ---------------------------------------------------------------------------

const API_PATH = "/api/feedback";
const STATUS_PATH = FEEDBACK_STATUS_PATH;
const FOLLOW_UP_PATH = FEEDBACK_FOLLOW_UP_PATH;
const DEFAULT_ALLOWED_ORIGINS = [
  "http://127.0.0.1:4310",
  "http://localhost:4310",
  "http://127.0.0.1:5173",
  "http://localhost:5173",
  "http://127.0.0.1:5174",
  "http://localhost:5174",
];

const DAY_SECONDS = 24 * 60 * 60;
const HOUR_SECONDS = 60 * 60;

/** Defaults for the limits that moved out of `wrangler.toml` into the dashboard. */
const DEFAULT_INSTALL_DAILY_LIMIT = 5;
const DEFAULT_IP_HOURLY_LIMIT = 10;
const DEFAULT_DEDUP_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Status reads are cheap but public; the cap is per IP per hour. */
const DEFAULT_STATUS_IP_HOURLY_LIMIT = 60;
const DEFAULT_FOLLOWUP_INSTALL_DAILY_LIMIT = 10;
const DEFAULT_FOLLOWUP_IP_HOURLY_LIMIT = 20;
/** The receipt mapping outlives dedupe: a report stays followable for a quarter. */
const DEFAULT_RECEIPT_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Minimal surface of Cloudflare KV; the real namespace is a compatible superset. */
export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

/**
 * Every operational value comes from the Cloudflare dashboard (Settings →
 * Variables). The per-install limits and the dedupe TTL keep the values this
 * Worker used to ship in `wrangler.toml`, so a deploy that does not re-enter
 * them keeps serving instead of answering 503 to every report. The
 * repository-wide issue quota has no default: forgetting it should be loud.
 */
export interface WorkerEnv {
  FEEDBACK_KV?: KVNamespaceLike;
  FEEDBACK_COORDINATOR?: CoordinationNamespace;
  FEEDBACK_LEGACY_DRAINED_BEFORE?: string;
  GITHUB_TOKEN?: string;
  REPO_OWNER?: string;
  REPO_NAME?: string;
  INSTALL_DAILY_LIMIT?: string;
  IP_HOURLY_LIMIT?: string;
  STATUS_IP_HOURLY_LIMIT?: string;
  FOLLOWUP_INSTALL_DAILY_LIMIT?: string;
  FOLLOWUP_IP_HOURLY_LIMIT?: string;
  DAILY_ISSUE_LIMIT?: string;
  DEDUP_TTL_SECONDS?: string;
  RECEIPT_TTL_SECONDS?: string;
  /** PENDING CONTRACT: extra logins (bot) allowed to write public notes. */
  PUBLIC_NOTE_AUTHORS?: string;
  ALLOWED_ORIGINS?: string;
}

export interface WorkerConfig {
  token: string;
  repoOwner: string;
  repoName: string;
  installDailyLimit: number;
  ipHourlyLimit: number;
  statusIpHourlyLimit: number;
  followupInstallDailyLimit: number;
  followupIpHourlyLimit: number;
  receiptTtlSeconds: number;
  dailyIssueLimit: number;
  dedupTtlSeconds: number;
  legacyDrainedBefore: string;
  publicNoteAuthors: string[];
}

export interface FeedbackDeps {
  fetchImpl?: typeof fetch;
  now?: () => Date;
  randomBytes?: (length: number) => Uint8Array;
}

export interface ExecutionContextLike {
  waitUntil?(promise: Promise<unknown>): void;
}

function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  return crypto.subtle.digest("SHA-256", data).then((digest) =>
    Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join(""),
  );
}

function dayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function hourKey(now: Date): string {
  return now.toISOString().slice(0, 13);
}

function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ?? "";
}

function allowedOrigins(env: WorkerEnv): string[] {
  const extra = (env.ALLOWED_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  return [...DEFAULT_ALLOWED_ORIGINS, ...extra];
}

function originAllowed(origin: string | null, allowed: string[]): boolean {
  return origin !== null && allowed.includes(origin);
}

function json(body: unknown, status: number, corsOrigin: string | null, extra: Record<string, string> = {}): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...extra };
  if (corsOrigin) headers["Access-Control-Allow-Origin"] = corsOrigin;
  headers["Vary"] = "Origin";
  return new Response(JSON.stringify(body), { status, headers });
}

async function increment(kv: KVNamespaceLike, key: string, ttl: number): Promise<number> {
  const previous = await kv.get(key);
  const value = (previous ? Number(previous) : 0) + 1;
  await kv.put(key, String(value), { expirationTtl: ttl });
  return value;
}

function readString(env: WorkerEnv, name: keyof WorkerEnv): string | undefined {
  const value = env[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readPositiveInteger(env: WorkerEnv, name: keyof WorkerEnv): number | undefined {
  const raw = readString(env, name);
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Missing values use the fallback; a value that is present but invalid is still
 *  a configuration error, so a typo never silently becomes the default. */
function readLimit(env: WorkerEnv, name: keyof WorkerEnv, fallback: number): number | undefined {
  return readString(env, name) === undefined ? fallback : readPositiveInteger(env, name);
}

/**
 * Read the dashboard configuration. Every miss is logged by name because
 * `wrangler tail` is the only place an operator can see why a deployment
 * answers 503, and the client intentionally gets no detail.
 */
export function readConfig(env: WorkerEnv): WorkerConfig | undefined {
  const missing: string[] = [];
  const token = readString(env, "GITHUB_TOKEN");
  const repoOwner = readString(env, "REPO_OWNER");
  const repoName = readString(env, "REPO_NAME");
  const installDailyLimit = readLimit(env, "INSTALL_DAILY_LIMIT", DEFAULT_INSTALL_DAILY_LIMIT);
  const ipHourlyLimit = readLimit(env, "IP_HOURLY_LIMIT", DEFAULT_IP_HOURLY_LIMIT);
  const statusIpHourlyLimit = readLimit(env, "STATUS_IP_HOURLY_LIMIT", DEFAULT_STATUS_IP_HOURLY_LIMIT);
  const followupInstallDailyLimit = readLimit(env, "FOLLOWUP_INSTALL_DAILY_LIMIT", DEFAULT_FOLLOWUP_INSTALL_DAILY_LIMIT);
  const followupIpHourlyLimit = readLimit(env, "FOLLOWUP_IP_HOURLY_LIMIT", DEFAULT_FOLLOWUP_IP_HOURLY_LIMIT);
  const receiptTtlSeconds = readLimit(env, "RECEIPT_TTL_SECONDS", DEFAULT_RECEIPT_TTL_SECONDS);
  const dailyIssueLimit = readPositiveInteger(env, "DAILY_ISSUE_LIMIT");
  const dedupTtlSeconds = readLimit(env, "DEDUP_TTL_SECONDS", DEFAULT_DEDUP_TTL_SECONDS);
  const legacyDrainedBefore = readString(env, "FEEDBACK_LEGACY_DRAINED_BEFORE");

  if (!env.FEEDBACK_KV) missing.push("FEEDBACK_KV binding");
  if (!env.FEEDBACK_COORDINATOR) missing.push("FEEDBACK_COORDINATOR binding");
  if (!legacyDrainedBefore || !/^\d{4}-\d{2}-\d{2}$/.test(legacyDrainedBefore)
    || !Number.isFinite(Date.parse(`${legacyDrainedBefore}T00:00:00Z`))
    || new Date(`${legacyDrainedBefore}T00:00:00Z`).toISOString().slice(0, 10) !== legacyDrainedBefore) missing.push("FEEDBACK_LEGACY_DRAINED_BEFORE");
  if (!token) missing.push("GITHUB_TOKEN");
  if (!repoOwner) missing.push("REPO_OWNER");
  if (!repoName) missing.push("REPO_NAME");
  if (!installDailyLimit) missing.push("INSTALL_DAILY_LIMIT");
  if (!ipHourlyLimit) missing.push("IP_HOURLY_LIMIT");
  if (!statusIpHourlyLimit) missing.push("STATUS_IP_HOURLY_LIMIT");
  if (!followupInstallDailyLimit) missing.push("FOLLOWUP_INSTALL_DAILY_LIMIT");
  if (!followupIpHourlyLimit) missing.push("FOLLOWUP_IP_HOURLY_LIMIT");
  if (!dailyIssueLimit) missing.push("DAILY_ISSUE_LIMIT");
  // KV rejects an expirationTtl below 60 seconds.
  if (!dedupTtlSeconds || dedupTtlSeconds < 60) missing.push("DEDUP_TTL_SECONDS");
  if (!receiptTtlSeconds || receiptTtlSeconds < 60) missing.push("RECEIPT_TTL_SECONDS");

  if (missing.length > 0) {
    console.error(`feedback: misconfigured — set on the Cloudflare dashboard: ${missing.join(", ")}`);
    return undefined;
  }
  return {
    token: token!,
    repoOwner: repoOwner!,
    repoName: repoName!,
    installDailyLimit: installDailyLimit!,
    ipHourlyLimit: ipHourlyLimit!,
    statusIpHourlyLimit: statusIpHourlyLimit!,
    followupInstallDailyLimit: followupInstallDailyLimit!,
    followupIpHourlyLimit: followupIpHourlyLimit!,
    receiptTtlSeconds: receiptTtlSeconds!,
    dailyIssueLimit: dailyIssueLimit!,
    dedupTtlSeconds: dedupTtlSeconds!,
    legacyDrainedBefore: legacyDrainedBefore!,
    publicNoteAuthors: (readString(env, "PUBLIC_NOTE_AUTHORS") ?? "")
      .split(",").map((login) => login.trim().toLowerCase()).filter(Boolean),
  };
}

/** UTF-8 size of a string without materialising a second copy of a body that
 *  may be 24 MiB: `TextEncoder().encode()` would double the peak allocation. */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** The only part of the private issue a reporter may see: a fenced block that
 *  a maintainer opts into, never the report body or a comment. */
const PUBLIC_RESULT_PATTERN = /<!--\s*sd-feedback:public-result:start\s*-->([\s\S]*?)<!--\s*sd-feedback:public-result:end\s*-->/;

/** Labels carry the outcome; `closed` alone does not say "resolved". */
export function statusFromIssue(state: string, labels: string[]): FeedbackStatus {
  if (labels.includes("feedback:resolved")) return "resolved";
  if (labels.includes("feedback:declined")) return "declined";
  if (labels.includes("feedback:in-progress")) return "in-progress";
  return state === "closed" ? "closed" : "received";
}

export function publicResultFromBody(body: string): string | undefined {
  const text = PUBLIC_RESULT_PATTERN.exec(body)?.[1]?.trim();
  return text ? text.slice(0, FEEDBACK_STATUS_MAX_RESULT) : undefined;
}

/** PENDING CONTRACT: the sync job writes this block into the feedback issue. */
export function mainIssueUrlFromBody(body: string): string | undefined {
  // Reporter text is stripped before the issue is written; lastIndexOf keeps
  // the sync job's later block authoritative even if one slips through.
  const index = body.lastIndexOf(FEEDBACK_MAIN_ISSUE_MARKER);
  if (index < 0) return undefined;
  const text = /^(https:\/\/github\.com\/[^\s<>]+)/u.exec(body.slice(index + FEEDBACK_MAIN_ISSUE_MARKER.length).trimStart())?.[1];
  return text && FEEDBACK_MAIN_ISSUE_PATTERN.test(text) ? text : undefined;
}

const TRUSTED_COMMENT_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** HTML comments never belong in text shown to a reporter; see the note body
 *  builder. Non-greedy so two markers on one line do not swallow the text
 *  between them. */
const HTML_COMMENT_PATTERN = /<!--[\s\S]*?-->/g;

function isTrustedComment(comment: IssueCommentSnapshot, allowedAuthors: string[]): boolean {
  return TRUSTED_COMMENT_ASSOCIATIONS.has(comment.authorAssociation)
    || allowedAuthors.includes(comment.author);
}

/** Only marker-bearing comments from trusted authors become notes. */
export function publicNotesFromComments(
  comments: IssueCommentSnapshot[],
  allowedAuthors: string[] = [],
): FeedbackPublicNote[] {
  return comments
    .filter((comment) => comment.body.includes(FEEDBACK_PUBLIC_NOTE_MARKER) && isTrustedComment(comment, allowedAuthors))
    .map((comment) => ({
      id: comment.id,
      // Every HTML comment in the body is an annotation, not text for the
      // reporter: the opt-in marker itself, plus markers the posting platform
      // appends and the author cannot remove (the feedback bot adds a
      // `dept-bot-write` one). The body is returned verbatim, so leaving them
      // in would print raw comments in the dialog.
      body: comment.body.replace(HTML_COMMENT_PATTERN, "").trim(),
      createdAt: comment.createdAt,
    }))
    // PENDING CONTRACT: a note over the 20 KB cap needs the Worker-proxied
    // document link; until that exists, skip it rather than truncate silently.
    .filter((note) => note.body.length > 0
      && new TextEncoder().encode(note.body).length <= FEEDBACK_PUBLIC_NOTE_MAX_BYTES)
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
}

/** `GET /api/feedback/status` — read-only, receipt + install id, one issue. */
async function handleStatusRequest(
  request: Request,
  url: URL,
  env: WorkerEnv,
  deps: FeedbackDeps,
  corsOrigin: string | null,
): Promise<Response> {
  const config = readConfig(env);
  if (!config) return json({ error: "misconfigured" }, 503, corsOrigin);
  const kv = env.FEEDBACK_KV!;
  const now = deps.now ?? (() => new Date());

  const receipt = url.searchParams.get("receipt") ?? "";
  const installId = url.searchParams.get("installId") ?? "";
  if (!isValidReceipt(receipt) || installId.length === 0 || installId.length > 64) {
    return json({ error: "invalid", fields: {
      ...(isValidReceipt(receipt) ? {} : { receipt: "expected FB-XXXX-XXXX" }),
      ...(installId.length > 0 && installId.length <= 64 ? {} : { installId: "expected 1-64 characters" }),
    } }, 400, corsOrigin);
  }

  const ip = clientIp(request);
  if (ip) {
    const count = await increment(kv, `rl:status:${hourKey(now())}:${await sha256Hex(ip)}`, HOUR_SECONDS);
    if (count > config.statusIpHourlyLimit) return json({ error: "rate_limited" }, 429, corsOrigin);
  }

  let mapping: { issueNumber?: unknown; installIdHash?: unknown } | undefined;
  try {
    const raw = await kv.get(`receipt:${receipt}`);
    mapping = raw ? (JSON.parse(raw) as typeof mapping) : undefined;
  } catch {
    mapping = undefined;
  }
  // The same answer for "never existed" and "not this install": a receipt is
  // not a bearer token, so a caller must not learn that it is valid.
  if (!mapping || typeof mapping.issueNumber !== "number" || mapping.installIdHash !== await sha256Hex(installId)) {
    return json({ error: "no_record" }, 404, corsOrigin);
  }

  try {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const issue = await getIssue(fetchImpl, {
      token: config.token,
      owner: config.repoOwner,
      repo: config.repoName,
      number: mapping.issueNumber,
    });
    const body: Record<string, unknown> = {
      receipt,
      status: statusFromIssue(issue.state, issue.labels),
      updatedAt: issue.updatedAt,
    };
    const result = publicResultFromBody(issue.body);
    if (result) body.result = result;

    const issueUrl = mainIssueUrlFromBody(issue.body);
    if (issueUrl) body.issueUrl = issueUrl;

    // A comments failure must not hide the status: the status is the primary
    // answer, notes are an addition.
    try {
      // The whole marked set is returned on every read: a retracted note
      // disappears, and there is no cursor write on a quiet issue. An
      // incremental read needs a removal channel first.
      const comments = await listIssueComments(fetchImpl, {
        token: config.token,
        owner: config.repoOwner,
        repo: config.repoName,
        number: mapping.issueNumber,
      });
      const allNotes = publicNotesFromComments(comments, config.publicNoteAuthors);
      // Fill from the newest note: the latest maintainer reply is what the
      // user opens 我的反馈 for. Stop at the first note that does not fit, so
      // the response is a contiguous newest prefix and only older notes are
      // omitted.
      const kept: FeedbackPublicNote[] = [];
      let bytes = 0;
      let truncated = false;
      for (let index = allNotes.length - 1; index >= 0; index -= 1) {
        const note = allNotes[index]!;
        const size = new TextEncoder().encode(note.body).length;
        if (bytes + size > FEEDBACK_PUBLIC_NOTES_MAX_BYTES) {
          truncated = true;
          break;
        }
        kept.push(note);
        bytes += size;
      }
      kept.reverse();
      body.notes = kept;
      if (truncated) body.notesTruncated = true;
    } catch (error) {
      console.error(
        "feedback: comment read failed —",
        error instanceof Error ? error.message : String(error),
      );
    }

    return json(body, 200, corsOrigin, { "Cache-Control": "no-store" });
  } catch (error) {
    console.error(
      "feedback: status lookup failed —",
      error instanceof Error ? error.message : String(error),
    );
    return json({ error: "upstream_failed" }, 502, corsOrigin);
  }
}

/** `POST /api/feedback/follow-up` — append a user comment to the same issue. */
async function handleFollowUpRequest(
  request: Request,
  env: WorkerEnv,
  deps: FeedbackDeps,
  corsOrigin: string | null,
): Promise<Response> {
  const config = readConfig(env);
  if (!config) return json({ error: "misconfigured" }, 503, corsOrigin);
  const kv = env.FEEDBACK_KV!;
  const now = deps.now ?? (() => new Date());
  const fetchImpl = deps.fetchImpl ?? fetch;

  const declaredLength = Number(request.headers.get("Content-Length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > FEEDBACK_MAX_BYTES) {
    return json({ error: "too_large" }, 413, corsOrigin);
  }
  let raw = await request.text();
  if (utf8ByteLength(raw) > FEEDBACK_MAX_BYTES) return json({ error: "too_large" }, 413, corsOrigin);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_json" }, 400, corsOrigin);
  }
  raw = "";
  if (typeof parsed !== "object" || parsed === null || (parsed as { v?: unknown }).v !== 1) {
    return json({ error: "invalid", fields: { v: "expected 1" } }, 400, corsOrigin);
  }
  const submission = parsed as FeedbackFollowUpSubmission;
  const errors = validateFeedbackFollowUp(submission);
  if (errors.length > 0) {
    return json({ error: "invalid", fields: Object.fromEntries(errors.map((error) => [error.field, error.reason])) }, 400, corsOrigin);
  }

  const installId = submission.installId;
  const mappingRaw = await kv.get(`receipt:${submission.receipt}`);
  let mapping: { issueNumber?: unknown; installIdHash?: unknown } | undefined;
  try {
    mapping = mappingRaw ? (JSON.parse(mappingRaw) as typeof mapping) : undefined;
  } catch {
    mapping = undefined;
  }
  if (!mapping || typeof mapping.issueNumber !== "number" || mapping.installIdHash !== await sha256Hex(installId)) {
    return json({ error: "no_record" }, 404, corsOrigin);
  }

  const imageDigests: string[] = [];
  for (const image of submission.images ?? []) imageDigests.push(await sha256Hex(image.data));
  const dedupKey = `followup:${await sha256Hex(`${installId}\n${submission.receipt}\n${submission.body}\n${imageDigests.join(",")}`)}`;
  const instant = now();
  const ip = clientIp(request);
  const counters = [
    { key: `rl:followup:install:${dayKey(instant)}:${installId}`, limit: config.followupInstallDailyLimit, expiresAt: instant.getTime() + DAY_SECONDS * 1000, kind: "rate" as const },
    ...(ip ? [{ key: `rl:followup:ip:${hourKey(instant)}:${await sha256Hex(ip)}`, limit: config.followupIpHourlyLimit, expiresAt: instant.getTime() + HOUR_SECONDS * 1000, kind: "rate" as const }] : []),
  ];
  const coordinated: CoordinatedFollowUp = {
    submission,
    issueNumber: mapping.issueNumber,
    dedupKey,
    receipt: submission.receipt,
    createdAt: instant.toISOString(),
    counters: await Promise.all(counters.map(async (counter) => ({ ...counter, legacyCount: Number(await kv.get(counter.key) ?? "0") }))),
  };
  try {
    const namespace = env.FEEDBACK_COORDINATOR!;
    const id = namespace.idFromName(`${config.repoOwner.toLowerCase()}/${config.repoName.toLowerCase()}`);
    const result = await namespace.get(id).fetch("https://feedback-coordinator/follow-up", { method: "POST", body: JSON.stringify(coordinated) });
    return json(await result.json(), result.status, corsOrigin, result.status === 503 ? { "Retry-After": "5" } : {});
  } catch {
    return json({ error: "unavailable" }, 503, corsOrigin);
  }
}

export async function handleRequest(request: Request, env: WorkerEnv, deps: FeedbackDeps = {}): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const origin = request.headers.get("Origin");
  const allowed = allowedOrigins(env);

  // CORS preflight: a JSON POST from the browser is always preceded by OPTIONS.
  if (request.method === "OPTIONS") {
    if (!originAllowed(origin, allowed)) return new Response(null, { status: 403 });
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": origin!,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  const url = new URL(request.url);
  const corsOrigin = origin && originAllowed(origin, allowed) ? origin : null;
  if (url.pathname === STATUS_PATH) {
    if (request.method !== "GET") {
      return new Response("method not allowed", { status: 405, headers: { Allow: "GET, OPTIONS" } });
    }
    // Origin is a coarse browser-cross-site filter, not a security boundary. No
    // Origin header (Electron shell / CLI) is allowed through.
    if (origin !== null && !originAllowed(origin, allowed)) {
      return json({ error: "forbidden" }, 403, corsOrigin);
    }
    return handleStatusRequest(request, url, env, deps, corsOrigin);
  }

  if (url.pathname === FOLLOW_UP_PATH) {
    if (request.method !== "POST") {
      return new Response("method not allowed", { status: 405, headers: { Allow: "POST, OPTIONS" } });
    }
    if (origin !== null && !originAllowed(origin, allowed)) {
      return json({ error: "forbidden" }, 403, corsOrigin);
    }
    return handleFollowUpRequest(request, env, deps, corsOrigin);
  }

  if (url.pathname !== API_PATH) return new Response("not found", { status: 404 });
  if (request.method !== "POST") {
    return new Response("method not allowed", { status: 405, headers: { Allow: "POST, OPTIONS" } });
  }

  // Origin is a coarse browser-cross-site filter, not a security boundary. No
  // Origin header (Electron shell / CLI) is allowed through.
  if (origin !== null && !originAllowed(origin, allowed)) {
    return json({ error: "forbidden" }, 403, corsOrigin);
  }

  const config = readConfig(env);
  if (!config) return json({ error: "misconfigured" }, 503, corsOrigin);
  if (now().getTime() < Date.parse(`${config.legacyDrainedBefore}T00:00:00Z`)) {
    return json({ error: "unavailable" }, 503, corsOrigin, { "Retry-After": "3600" });
  }
  const kv = env.FEEDBACK_KV!;

  // Reject an oversized upload before buffering it. The header is advisory, so
  // the exact size is still checked below without copying the string.
  const declaredLength = Number(request.headers.get("Content-Length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > FEEDBACK_MAX_BYTES) {
    return json({ error: "too_large" }, 413, corsOrigin);
  }
  let raw = await request.text();
  if (utf8ByteLength(raw) > FEEDBACK_MAX_BYTES) {
    return json({ error: "too_large" }, 413, corsOrigin);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_json" }, 400, corsOrigin);
  }
  // Release the serialised body before image uploads hold their own copies.
  raw = "";
  if (typeof parsed !== "object" || parsed === null || (parsed as { v?: unknown }).v !== 1) {
    return json({ error: "invalid", fields: { v: "expected 1" } }, 400, corsOrigin);
  }

  const submission = parsed as FeedbackSubmission;
  const errors = validateFeedbackSubmission(submission);
  if (errors.length > 0) {
    const fields = Object.fromEntries(errors.map((error) => [error.field, error.reason]));
    return json({ error: "invalid", fields }, 400, corsOrigin);
  }

  const installId = (submission.meta?.installId ?? "").slice(0, 64);

  // Dedupe before the counters: a client retrying the same report must not spend
  // its own daily allowance or the shared quota on a request that creates
  // nothing. Keyed by reporter as well as content: the offline screen seeds every
  // user with the same failure text, so a content-only key would hand one user's
  // receipt to another and silently drop their report. Screenshots are part of
  // the content, otherwise the same words with a new screenshot would be a 409.
  // Each image is folded in by digest instead of concatenating its Base64 body,
  // which would copy up to 22 MiB of strings just to hash them. Digests are
  // computed one at a time so only one image buffer is live at a time.
  const imageDigests: string[] = [];
  for (const image of submission.images ?? []) {
    imageDigests.push(await sha256Hex(image.data));
  }
  const dedupKey = `dedup:${await sha256Hex(
    `${installId}\n${submission.kind}\n${submission.body}\n${imageDigests.join(",")}`,
  )}`;
  const existingReceipt = await kv.get(dedupKey);
  if (existingReceipt) {
    return json({ error: "duplicate", receipt: existingReceipt }, 409, corsOrigin);
  }

  const ip = clientIp(request);
  const instant = now(), day = dayKey(instant);
  const counters = [
    { key: `quota:issues:${day}`, limit: config.dailyIssueLimit, expiresAt: instant.getTime() + DAY_SECONDS * 1000, kind: "quota" as const },
    ...(installId ? [{ key: `rl:install:${day}:${installId}`, limit: config.installDailyLimit, expiresAt: instant.getTime() + DAY_SECONDS * 1000, kind: "rate" as const }] : []),
    ...(ip ? [{ key: `rl:ip:${hourKey(instant)}:${await sha256Hex(ip)}`, limit: config.ipHourlyLimit, expiresAt: instant.getTime() + HOUR_SECONDS * 1000, kind: "rate" as const }] : []),
  ];
  const coordinated: CoordinatedSubmission = { submission, dedupKey, receipt: generateReceipt(deps.randomBytes), createdAt: instant.toISOString(),
    counters: await Promise.all(counters.map(async counter => ({ ...counter, legacyCount: Number(await kv.get(counter.key) ?? "0") }))) };
  try {
    const namespace = env.FEEDBACK_COORDINATOR!;
    const id = namespace.idFromName(`${config.repoOwner.toLowerCase()}/${config.repoName.toLowerCase()}`);
    const result = await namespace.get(id).fetch("https://feedback-coordinator/submit", { method: "POST", body: JSON.stringify(coordinated) });
    return json(await result.json(), result.status, corsOrigin, result.status === 503 ? { "Retry-After": "5" } : {});
  } catch {
    // A lost coordinator response must never fall back to an uncoordinated POST.
    return json({ error: "unavailable" }, 503, corsOrigin);
  }
}

export interface DeliveryResult { status: number; body: Record<string, unknown>; definitiveFailure?: boolean }

export interface FollowUpDeliveryResult extends DeliveryResult {
  commentId?: string;
  commentCreatedAt?: string;
}

/** Uploads the follow-up screenshots and appends the comment. Reservation and
 *  dedupe live in FeedbackCoordinator, exactly like the report path. */
export async function deliverFollowUp(
  submission: FeedbackFollowUpSubmission,
  issueNumber: number,
  config: WorkerConfig,
  createdAt: string,
  fetchImpl: typeof fetch,
): Promise<FollowUpDeliveryResult> {
  const installId = submission.installId;
  const images = submission.images ?? [];
  const urls: string[] = [];
  const uploadedPaths: string[] = [];
  let failed = 0;
  const stamp = createdAt.replace(/[:.]/g, "-");
  const pathPrefix = `${submission.receipt}/followup-${stamp}-${(await sha256Hex(installId)).slice(0, 8)}`;
  for (let index = 0; index < images.length; index += 1) {
    try {
      const uploaded = await uploadFeedbackImage(fetchImpl, {
        token: config.token,
        owner: config.repoOwner,
        repo: config.repoName,
        receipt: submission.receipt,
        pathPrefix,
        index,
        image: images[index]!,
      });
      urls.push(uploaded.url);
      uploadedPaths.push(uploaded.path);
    } catch (error) {
      urls.push("");
      failed += 1;
      console.error(
        `feedback: follow-up image ${index + 1} upload failed —`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  try {
    const comment = await createIssueComment(fetchImpl, {
      token: config.token,
      owner: config.repoOwner,
      repo: config.repoName,
      number: issueNumber,
      body: followUpCommentBody(
        submission.receipt, submission, { urls, failed },
        (await sha256Hex(installId)).slice(0, 8),
      ),
    });
    return {
      status: 201,
      body: { receipt: submission.receipt, commentId: comment.id, createdAt: comment.createdAt },
      commentId: comment.id,
      commentCreatedAt: comment.createdAt,
    };
  } catch (error) {
    console.error(
      "feedback: follow-up comment create failed —",
      error instanceof Error ? error.message : String(error),
    );
    const definitiveFailure = error instanceof GitHubIssueError && error.status >= 400 && error.status < 500 && error.status !== 408;
    const cleanup = await Promise.allSettled((definitiveFailure ? uploadedPaths : []).map((path) =>
      deleteFeedbackImage(fetchImpl, {
        token: config.token,
        owner: config.repoOwner,
        repo: config.repoName,
        path,
      })));
    for (const result of cleanup) {
      if (result.status === "rejected") {
        console.error(
          "feedback: orphaned follow-up screenshot cleanup failed —",
          result.reason instanceof Error ? result.reason.message : String(result.reason),
        );
      }
    }
    return { status: 502, body: { error: "upstream_failed" }, definitiveFailure };
  }
}
export async function deliverFeedback(submission: FeedbackSubmission, config: WorkerConfig, receipt: string,
  createdAt: string, fetchImpl: typeof fetch, kv: KVNamespaceLike): Promise<DeliveryResult> {
  const installId = (submission.meta?.installId ?? "").slice(0, 64);

  // Screenshots go into the repository first, because the issue body needs
  // their URLs. Uploads run one at a time: eight 2 MiB images in parallel would
  // hold tens of megabytes of extra request bodies in memory at once and can
  // trip GitHub's secondary rate limits. A failed upload must not lose the
  // report: the body records the failure and the issue is still created. If the
  // issue itself cannot be created, the files already uploaded are removed so a
  // retry does not leave orphaned screenshots behind.
  const images = submission.images ?? [];
  const urls: string[] = [];
  const uploadedPaths: string[] = [];
  let failed = 0;
  for (let index = 0; index < images.length; index += 1) {
    try {
      const uploaded = await uploadFeedbackImage(fetchImpl, {
        token: config.token,
        owner: config.repoOwner,
        repo: config.repoName,
        receipt,
        index,
        image: images[index]!,
      });
      urls.push(uploaded.url);
      uploadedPaths.push(uploaded.path);
    } catch (error) {
      urls.push("");
      failed += 1;
      console.error(
        `feedback: image ${index + 1} upload failed —`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  let issueNumber: number;
  try {
    const issue = await createIssue(fetchImpl, {
      token: config.token,
      owner: config.repoOwner,
      repo: config.repoName,
      receipt,
      submission,
      attachments: { urls, failed },
    });
    issueNumber = issue.number;
  } catch (error) {
    // Never surface the token or internal stack to the client (AC-27); log the
    // GitHub status so operators can tell a 401 from a 422 in `wrangler tail`.
    console.error(
      "feedback: github issue create failed —",
      error instanceof Error ? error.message : String(error),
    );
    const definitiveFailure = error instanceof GitHubIssueError && error.status >= 400 && error.status < 500 && error.status !== 408;
    // A lost response or a 5xx may follow an actual committed issue. Keep its
    // images and reservation until operators reconcile the receipt.
    const cleanup = await Promise.allSettled((definitiveFailure ? uploadedPaths : []).map((path) =>
        deleteFeedbackImage(fetchImpl, {
          token: config.token,
          owner: config.repoOwner,
          repo: config.repoName,
          path,
        })));
    for (const result of cleanup) {
      if (result.status === "rejected") {
        console.error(
          "feedback: orphaned screenshot cleanup failed —",
          result.reason instanceof Error ? result.reason.message : String(result.reason),
        );
      }
    }
    return { status: 502, body: { error: "upstream_failed", receipt }, definitiveFailure };
  }

  // The dedupe record expires in days; the receipt mapping lives for a quarter
  // so the user can still follow a report after the duplicate window closed.
  // A failed write must not lose the report, only its status lookup, so it is
  // logged and the 201 still goes out.
  try {
    await kv.put(`receipt:${receipt}`, JSON.stringify({
      issueNumber,
      installIdHash: await sha256Hex(installId),
      createdAt,
    }), { expirationTtl: config.receiptTtlSeconds });
  } catch (error) {
    console.error(
      "feedback: receipt mapping write failed —",
      error instanceof Error ? error.message : String(error),
    );
  }
  return { status: 201, body: { receipt, createdAt } };
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContextLike): Promise<Response> {
    return handleRequest(request, env);
  },
};
