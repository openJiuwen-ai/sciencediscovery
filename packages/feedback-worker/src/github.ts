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

import type { FeedbackFollowUpSubmission, FeedbackImage, FeedbackSubmission } from "@sciencediscovery/operational-logging/feedback";
import { FEEDBACK_FOLLOW_UP_MARKER, redactFeedbackText, sanitizeFeedbackImageName, stripFeedbackMarkers } from "@sciencediscovery/operational-logging/feedback";

/** URLs for the screenshots that made it into the repository, index-aligned
 *  with `submission.images` (an empty string marks a failed upload), plus the
 *  failure count so the issue can say so instead of silently dropping them. */
export interface FeedbackAttachments {
  urls: string[];
  failed: number;
}

export interface CreateIssueRequest {
  token: string;
  owner: string;
  repo: string;
  receipt: string;
  submission: FeedbackSubmission;
  attachments?: FeedbackAttachments;
}

export interface ImageUploadRequest {
  token: string;
  owner: string;
  repo: string;
  receipt: string;
  index: number;
  image: FeedbackImage;
  /** Defaults to the receipt; a follow-up uses a distinct subdirectory so it
   *  cannot overwrite the original report's screenshots. */
  pathPrefix?: string;
}

export interface IssueResult {
  number: number;
  htmlUrl: string;
}

/** The fields the status route reads; the body is inspected only for the
 *  maintainer-marked public result block. */
export interface IssueSnapshot {
  number: number;
  state: string;
  labels: string[];
  body: string;
  updatedAt: string;
}

export interface GetIssueRequest {
  token: string;
  owner: string;
  repo: string;
  number: number;
}

export async function getIssue(
  fetchImpl: typeof fetch,
  request: GetIssueRequest,
): Promise<IssueSnapshot> {
  const url = `${GITHUB_API}/repos/${request.owner}/${request.repo}/issues/${request.number}`;
  const response = await fetchImpl(url, { headers: githubHeaders(request.token) });
  if (!response.ok) throw new Error(`GitHub issue read failed: ${response.status}`);
  const data = (await response.json()) as {
    number?: number;
    state?: string;
    labels?: Array<{ name?: string }>;
    body?: string | null;
    updated_at?: string;
  };
  return {
    number: data.number ?? request.number,
    state: data.state ?? "open",
    labels: (data.labels ?? []).map((label) => label.name ?? "").filter(Boolean),
    body: data.body ?? "",
    updatedAt: data.updated_at ?? new Date(0).toISOString(),
  };
}

export class GitHubIssueError extends Error {
  constructor(readonly status: number, message = `GitHub issue create failed: ${status}`) { super(message); }
}

const GITHUB_API = "https://api.github.com";

/** The receipt in the title is a maintainer-facing identifier: support can find
 *  the report by code, and an export keeps the link. The status route resolves
 *  the issue through the `receipt:<code>` KV mapping, not through this title. */
export function issueTitle(receipt: string, title: string): string {
  return `[${receipt}] ${stripFeedbackMarkers(title)}`;
}

export function issueLabels(submission: FeedbackSubmission): string[] {
  const labels = [`kind:${submission.kind}`, "needs-triage"];
  if (submission.contact) labels.push(`contact:${submission.contact.type}`);
  return labels;
}

function field(value: string | undefined, fallback = "-"): string {
  const cleaned = stripFeedbackMarkers(value?.trim() ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
  return cleaned ? cleaned : fallback;
}

function imageExtension(mime: FeedbackImage["mime"]): string {
  switch (mime) {
    case "image/png": return "png";
    case "image/jpeg": return "jpg";
    case "image/webp": return "webp";
  }
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "User-Agent": "sciencediscovery-feedback",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

/**
 * Store one screenshot in the repository through the Contents API. The path is
 * derived from the receipt and the position, never from the user's filename, so
 * it cannot escape the folder or collide across reports. Returns the raw URL to
 * embed in the issue and the path needed to remove the file again.
 */
export async function uploadFeedbackImage(
  fetchImpl: typeof fetch,
  request: ImageUploadRequest,
): Promise<{ url: string; path: string }> {
  const { token, owner, repo, receipt, index, image } = request;
  const path = `feedback-images/${request.pathPrefix ?? receipt}/${index + 1}.${imageExtension(image.mime)}`;
  const response = await fetchImpl(`${GITHUB_API}/repos/${owner}/${repo}/contents/${path}`, {
    method: "PUT",
    headers: githubHeaders(token),
    body: JSON.stringify({
      message: `chore(feedback): attach screenshot for ${receipt}`,
      content: image.data,
    }),
  });
  if (!response.ok) throw new Error(`GitHub image upload failed: ${response.status}`);
  const data = (await response.json()) as { content?: { html_url?: string; download_url?: string } };
  const htmlUrl = data.content?.html_url;
  // `download_url` is only present on some responses; both point at the raw
  // bytes, which is what Markdown needs.
  const url = htmlUrl ? htmlUrl.replace("/blob/", "/raw/") : data.content?.download_url;
  if (!url) throw new Error("GitHub image upload returned no URL");
  return { url, path };
}

/** Remove one screenshot that was uploaded for an issue that never got created.
 *  Best effort: the caller only logs a failure here, because the report itself
 *  has already failed for a more important reason. */
export async function deleteFeedbackImage(
  fetchImpl: typeof fetch,
  request: { token: string; owner: string; repo: string; path: string },
): Promise<void> {
  const { token, owner, repo, path } = request;
  const url = `${GITHUB_API}/repos/${owner}/${repo}/contents/${path}`;
  const headers = githubHeaders(token);
  const lookup = await fetchImpl(url, { headers });
  if (!lookup.ok) throw new Error(`GitHub image lookup failed: ${lookup.status}`);
  const { sha } = (await lookup.json()) as { sha?: string };
  if (!sha) throw new Error("GitHub image lookup returned no sha");
  const response = await fetchImpl(url, {
    method: "DELETE",
    headers,
    body: JSON.stringify({
      message: `chore(feedback): drop orphaned screenshot ${path}`,
      sha,
    }),
  });
  if (!response.ok) throw new Error(`GitHub image delete failed: ${response.status}`);
}

/** Markdown body stamped with a version marker so future tools can re-parse it. */
export function issueBody(
  receipt: string,
  submission: FeedbackSubmission,
  attachments: FeedbackAttachments = { urls: [], failed: 0 },
): string {
  const meta = submission.meta ?? {};
  const installId = field(meta.installId).slice(0, 8);
  const contactLines = submission.contact
    ? `- type: ${submission.contact.type}\n- value: ${stripFeedbackMarkers(submission.contact.value)}`
    : "- none";
  const diagnostics = submission.diagnostics ? `\`\`\`text\n${stripFeedbackMarkers(submission.diagnostics)}\n\`\`\`` : "_(not attached)_";
  const images = (submission.images ?? []).map((image, index) => {
    const url = attachments.urls[index];
    // An upload that failed leaves a gap in the array; say which image is
    // missing rather than rendering a broken link.
    return url
      ? `![${sanitizeFeedbackImageName(image.name)}](${url})`
      : `- ${sanitizeFeedbackImageName(image.name)}（上传失败，见 Worker 日志）`;
  });
  const imageFailureNote = attachments.failed > 0
    ? [`> ${attachments.failed} 张截图上传失败，已在下方标注。`, ""]
    : [];
  return [
    "<!-- sd-feedback:v1 -->",
    "",
    "| 项 | 值 |",
    "| --- | --- |",
    `| 回执码 | ${receipt} |`,
    `| 类型 | ${submission.kind} |`,
    `| 版本 | ${field(meta.version)} |`,
    `| 系统 | ${field(meta.os)} |`,
    `| 语言 | ${field(meta.locale)} |`,
    `| install Id | ${installId} |`,
    "",
    "### 用户描述",
    "",
    stripFeedbackMarkers(submission.body),
    "",
    "### 诊断",
    "",
    diagnostics,
    "",
    ...(images.length > 0 ? ["### 截图", "", ...imageFailureNote, ...images, ""] : []),
    "### 联系方式（私有，勿外传）",
    "",
    contactLines,
    "",
  ].join("\n");
}

export async function createIssue(
  fetchImpl: typeof fetch,
  request: CreateIssueRequest,
): Promise<IssueResult> {
  const url = `${GITHUB_API}/repos/${request.owner}/${request.repo}/issues`;
  const send = (labels: string[] | undefined) => fetchImpl(url, {
    method: "POST",
    headers: githubHeaders(request.token),
    body: JSON.stringify({
      title: issueTitle(request.receipt, request.submission.title),
      body: issueBody(request.receipt, request.submission, request.attachments),
      ...(labels ? { labels } : {}),
    }),
  });

  let response = await send(issueLabels(request.submission));
  if (response.status === 422) {
    // A missing label fails the whole create with 422, and the deployment may
    // not have created every label. Retry unlabelled rather than lose the
    // report; triage can label it afterwards.
    response = await send(undefined);
  }
  if (!response.ok) throw new GitHubIssueError(response.status);
  const data = (await response.json()) as { number: number; html_url: string };
  return { number: data.number, htmlUrl: data.html_url };
}

export interface CreateIssueCommentRequest {
  token: string;
  owner: string;
  repo: string;
  number: number;
  body: string;
}

export async function createIssueComment(
  fetchImpl: typeof fetch,
  request: CreateIssueCommentRequest,
): Promise<{ id: string; createdAt: string }> {
  const url = `${GITHUB_API}/repos/${request.owner}/${request.repo}/issues/${request.number}/comments`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: githubHeaders(request.token),
    body: JSON.stringify({ body: request.body }),
  });
  if (!response.ok) throw new GitHubIssueError(response.status, `GitHub issue comment create failed: ${response.status}`);
  const data = (await response.json()) as { id?: number | string; created_at?: string };
  return {
    id: String(data.id ?? ""),
    createdAt: data.created_at ?? new Date().toISOString(),
  };
}

/** Comment body for a user's follow-up. The marker is what the bot keys on. */
export function followUpCommentBody(
  receipt: string,
  submission: FeedbackFollowUpSubmission,
  attachments: FeedbackAttachments = { urls: [], failed: 0 },
  installIdHash?: string,
): string {
  const meta = submission.meta ?? {};
  const installId = installIdHash ?? field(meta.installId).slice(0, 8);
  const images = (submission.images ?? []).map((image, index) => {
    const url = attachments.urls[index];
    return url
      ? `![${sanitizeFeedbackImageName(image.name)}](${url})`
      : `- ${sanitizeFeedbackImageName(image.name)}（上传失败，见 Worker 日志）`;
  });
  const imageFailureNote = attachments.failed > 0
    ? [`> ${attachments.failed} 张截图上传失败，已在下方标注。`, ""]
    : [];
  return [
    FEEDBACK_FOLLOW_UP_MARKER,
    "",
    "### 用户补充信息",
    "",
    redactFeedbackText(submission.body),
    "",
    ...(images.length > 0 ? ["### 截图", "", ...imageFailureNote, ...images, ""] : []),
    "| 项 | 值 |",
    "| --- | --- |",
    `| 回执码 | ${receipt} |`,
    `| 提交时间 | ${submission.clientTs} |`,
    `| 版本 | ${field(meta.version)} |`,
    `| 系统 | ${field(meta.os)} |`,
    `| 语言 | ${field(meta.locale)} |`,
    `| install Id | ${installId} |`,
    "",
  ].join("\n");
}

export interface IssueCommentSnapshot {
  id: string;
  body: string;
  author: string;
  authorAssociation: string;
  createdAt: string;
  updatedAt: string;
}

export interface ListIssueCommentsRequest {
  token: string;
  owner: string;
  repo: string;
  number: number;
  /** PENDING CONTRACT: incremental reads will pass the last seen timestamp. */
  since?: string;
}

/** Comments are read for the status route, which then keeps only the marked
 *  public notes; the caller never serializes this list as-is. */
export async function listIssueComments(
  fetchImpl: typeof fetch,
  request: ListIssueCommentsRequest,
): Promise<IssueCommentSnapshot[]> {
  const params = new URLSearchParams({ per_page: "100" });
  if (request.since) params.set("since", request.since);
  const url = `${GITHUB_API}/repos/${request.owner}/${request.repo}/issues/${request.number}/comments?${params.toString()}`;
  const response = await fetchImpl(url, { headers: githubHeaders(request.token) });
  if (!response.ok) throw new Error(`GitHub issue comments read failed: ${response.status}`);
  const data = (await response.json()) as Array<{
    id?: number | string;
    body?: string | null;
    user?: { login?: string };
    author_association?: string;
    created_at?: string;
    updated_at?: string;
  }>;
  if (!Array.isArray(data)) return [];
  return data.map((comment) => ({
    id: String(comment.id ?? ""),
    body: comment.body ?? "",
    author: (comment.user?.login ?? "").toLowerCase(),
    authorAssociation: (comment.author_association ?? "").toUpperCase(),
    createdAt: comment.created_at ?? new Date(0).toISOString(),
    updatedAt: comment.updated_at ?? comment.created_at ?? new Date(0).toISOString(),
  })).filter((comment) => comment.id.length > 0);
}
