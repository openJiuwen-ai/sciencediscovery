// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
//
// [Issue #2506] Structured startup failure + bounded copy.
//
// bootstrapPackaged keeps its fail-closed contract for a broken frozen
// payload, but the failure used to leave the module as a bare Error carrying
// only problems[0].kind + problems[0].path. main.ts therefore could not tell
// it from any other bootstrap failure, wrote nothing to shell.log, and pushed
// no stage — the loading page kept counting "正在连接后端…" forever.
//
// This module owns the error shape and the two copies the shell needs:
//   - the loading-page summary (bounded: counts + the first few paths), and
//   - the shell.log detail (all problems up to a cap, with expected/actual).
// It is pure and imports frozen-verify.ts type-only, so bootstrap.ts keeps
// its dynamic import of that module (worker + crypto) off the eager graph.

import type { FrozenVerifyProblem } from "./frozen-verify.ts";

/** The loading-page summary names at most this many mismatched files. */
export const STARTUP_FAILURE_SUMMARY_PATHS = 3;
/** shell.log lists at most this many problems before collapsing the rest. */
export const STARTUP_FAILURE_LOG_PROBLEMS = 20;
/** Longest single path the loading-page summary prints (log keeps it whole). */
const SUMMARY_PATH_CHARS = 72;
/** Longest message fragment a non-integrity failure puts on the page. */
const SUMMARY_MESSAGE_CHARS = 240;

const KIND_LABELS_ZH: Record<FrozenVerifyProblem["kind"], string> = {
  missing: "缺失",
  "not-a-file": "非文件",
  size: "大小",
  hash: "内容",
  manifest: "清单",
};

/** Thrown by bootstrapPackaged when the frozen payload disagrees with its
 *  build-time manifest. Carries every problem so callers can log the detail
 *  and show a bounded summary without re-parsing the message string. */
export class FrozenPayloadIntegrityError extends Error {
  readonly problems: FrozenVerifyProblem[];

  constructor(problems: FrozenVerifyProblem[]) {
    super(frozenIntegrityHeadline(problems));
    this.name = "FrozenPayloadIntegrityError";
    this.problems = problems;
  }
}

/** One-line headline; keeps the historical prefix and names the first
 *  problem, matching what callers/tests already matched on. */
export function frozenIntegrityHeadline(problems: FrozenVerifyProblem[]): string {
  const first = problems[0];
  const head = first ? `${first.kind} ${first.path}${sizeSuffix(first)}` : "unknown problem";
  const plural = problems.length === 1 ? "" : "s";
  return `frozen payload integrity check FAILED: ${head} (${problems.length} problem${plural}); reinstall ScienceDiscovery.`;
}

/** Bounded, user-facing summary of a startup failure. */
export function startupFailureSummary(error: unknown): string {
  const problems = frozenProblems(error);
  if (problems !== null) return frozenIntegritySummary(problems);
  const message = errorMessage(error);
  const short = message.length > SUMMARY_MESSAGE_CHARS
    ? `${message.slice(0, SUMMARY_MESSAGE_CHARS - 1)}…`
    : message;
  return `启动失败：${short || "未知错误"}。可点「重试」重新启动；若反复失败，请点「打开日志」查看原因，或重新安装 ScienceDiscovery。`;
}

/** shell.log lines for a startup failure: one line per problem (capped) for
 *  an integrity failure, the stack for anything else. */
export function startupFailureDetailLines(error: unknown): string[] {
  const problems = frozenProblems(error);
  if (problems !== null) {
    const lines = [frozenIntegrityHeadline(problems)];
    for (const problem of problems.slice(0, STARTUP_FAILURE_LOG_PROBLEMS)) {
      lines.push(`  ${describeProblem(problem)}`);
    }
    if (problems.length > STARTUP_FAILURE_LOG_PROBLEMS) {
      lines.push(`  … and ${problems.length - STARTUP_FAILURE_LOG_PROBLEMS} more mismatched file(s)`);
    }
    return lines;
  }
  const message = errorMessage(error);
  const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
  if (stack && stack.includes(message)) return stack.split("\n");
  return [message || "unknown startup failure"];
}

export interface StartupFailureCopy {
  summary: string;
  detailLines: string[];
}

/** Both copies in one call, so main.ts cannot log one shape and show another. */
export function startupFailureCopy(error: unknown): StartupFailureCopy {
  return { summary: startupFailureSummary(error), detailLines: startupFailureDetailLines(error) };
}

function frozenIntegritySummary(problems: FrozenVerifyProblem[]): string {
  const counts = countKinds(problems);
  const named = problems.slice(0, STARTUP_FAILURE_SUMMARY_PATHS).map((problem) => truncatePath(problem.path));
  const more = problems.length > named.length ? " 等" : "";
  const examples = named.length > 0 ? `，例如 ${named.join("、")}${more}` : "";
  return `安装文件校验失败：${problems.length} 个文件与安装清单不一致（${counts}）${examples}。`
    + "启动已被阻止；请重新安装 ScienceDiscovery，修复安装文件后可点「重试」重新校验（详见「打开日志」）。";
}

function countKinds(problems: FrozenVerifyProblem[]): string {
  const order: FrozenVerifyProblem["kind"][] = ["size", "hash", "missing", "not-a-file", "manifest"];
  const counts = new Map<FrozenVerifyProblem["kind"], number>();
  for (const problem of problems) {
    counts.set(problem.kind, (counts.get(problem.kind) ?? 0) + 1);
  }
  const parts = order
    .filter((kind) => (counts.get(kind) ?? 0) > 0)
    .map((kind) => `${counts.get(kind)} 个${KIND_LABELS_ZH[kind]}`);
  return parts.length > 0 ? parts.join("、") : "未知类型";
}

function describeProblem(problem: FrozenVerifyProblem): string {
  switch (problem.kind) {
    case "size":
      return `size ${problem.path} expected=${problem.expected ?? "?"} actual=${problem.actual ?? "?"}`;
    case "hash":
      return `hash ${problem.path} expected=${shortDigest(problem.expected)} actual=${shortDigest(problem.actual)}`;
    default:
      return `${problem.kind} ${problem.path}`;
  }
}

function sizeSuffix(problem: FrozenVerifyProblem): string {
  if (problem.kind !== "size") return "";
  return ` (expected ${problem.expected ?? "?"} bytes, actual ${problem.actual ?? "?"} bytes)`;
}

function shortDigest(value: number | string | undefined): string {
  if (value === undefined) return "?";
  const text = String(value);
  return text.length > 16 ? `${text.slice(0, 16)}…` : text;
}

/** Keep the filename end, where the mismatch is recognisable; the log keeps
 *  the whole path. */
function truncatePath(path: string): string {
  return path.length > SUMMARY_PATH_CHARS ? `…${path.slice(-(SUMMARY_PATH_CHARS - 1))}` : path;
}

/** Accept the structured error by shape as well as by class: a caller that
 *  received the error through a serialization boundary still gets the
 *  bounded per-file summary instead of the generic copy. */
function frozenProblems(error: unknown): FrozenVerifyProblem[] | null {
  if (error instanceof FrozenPayloadIntegrityError) return error.problems;
  const candidate = error as { name?: unknown; problems?: unknown } | null;
  if (candidate && candidate.name === "FrozenPayloadIntegrityError" && Array.isArray(candidate.problems)) {
    return candidate.problems as FrozenVerifyProblem[];
  }
  return null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return String(error);
  } catch {
    return "unknown error";
  }
}
