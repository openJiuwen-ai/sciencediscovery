// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
// [2506] Startup-failure surfacing: the pure text decisions.
//
// The shell's daily startup path used to `void startupFlow(...)` without a
// catch, so any bootstrap rejection (most visibly the frozen payload
// integrity gate) died as an unhandled rejection: no shell.log line, no
// "error" stage, and the loading page sat on "正在连接后端…" with its timer
// running forever (issue #2506).
//
// main.ts now catches that rejection and pushes an "error" stage, but the
// copy itself lives here so it can be unit-tested without Electron: what
// the user reads, and how many file names the summary is allowed to name,
// are pure functions of the error object.
//
// Two constraints carried over from the field report:
//   - a 14k-file payload can produce thousands of problems; never dump them
//     into one banner — count by kind and show a bounded sample;
//   - the frozen-verify problems already carry expected/actual sizes
//     (frozen-verify.ts FrozenVerifyProblem), so a size mismatch must read
//     as a size mismatch instead of a bare path.

/** The shape frozen-verify.ts reports per problem. Structural (not an
 *  import) so this module stays Electron-free and testable on its own. */
export interface StartupFailureProblem {
  path: string;
  kind: string;
  expected?: number | string;
  actual?: number | string;
}

/** How many concrete paths the banner names before it switches to a count. */
const SAMPLE_LIMIT = 3;

/** How many per-file lines the log detail carries; the banner says so. */
export const LOG_DETAIL_LIMIT = 50;

/** Kind → the words a user can act on ("大小不符" beats "size"). */
const KIND_LABELS: Record<string, string> = {
  size: "大小不符",
  missing: "文件缺失",
  "not-a-file": "路径不是文件",
  hash: "内容被改动",
  manifest: "安装清单异常",
};

function formatBytes(n: number): string {
  // Exact bytes below 10 KB: the field case is a .pyc that drifted by 42 B,
  // and "3.3 KB → 3.3 KB" would read as no difference at all.
  if (n < 10 * 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** One problem as a short phrase: the path, plus both sizes when the
 *  failure IS a size mismatch (the field case: 16,160 B expected). */
export function describeProblem(problem: StartupFailureProblem): string {
  const { path, kind, expected, actual } = problem;
  if (kind === "size" && typeof expected === "number" && typeof actual === "number") {
    // [2506 F1] Above 10 KB formatBytes rounds to one decimal, so a drift
    // smaller than the rounding step (the field report's 12786 → 12828 and
    // 27710 → 27752) would print the SAME string on both sides — a banner
    // that says "大小不符" while showing equal sizes reads as broken. When
    // the two renderings collapse, fall back to exact bytes for this pair.
    const shownExpected = formatBytes(expected);
    const shownActual = formatBytes(actual);
    const [expectedText, actualText] = shownExpected === shownActual
      ? [`${expected} B`, `${actual} B`]
      : [shownExpected, shownActual];
    return `${path}（期望 ${expectedText}，实际 ${actualText}）`;
  }
  return path;
}

/**
 * "N 个文件与安装清单不一致（k 个大小不符，m 个文件缺失），例如 a、b、c" —
 * bounded: counts for every kind, at most `limit` concrete paths.
 */
export function summarizeIntegrityProblems(
  problems: readonly StartupFailureProblem[],
  limit: number = SAMPLE_LIMIT,
): string {
  const counts = new Map<string, number>();
  for (const problem of problems) counts.set(problem.kind, (counts.get(problem.kind) ?? 0) + 1);
  const parts = [...counts.entries()].map(([kind, n]) => `${n} 个${KIND_LABELS[kind] ?? kind}`);
  const sample = problems.slice(0, limit).map(describeProblem).join("、");
  const more = problems.length > limit ? ` 等（共 ${problems.length} 个）` : "";
  return `${problems.length} 个文件与安装清单不一致（${parts.join("，")}），例如 ${sample}${more}`;
}

/**
 * The banner text for a failed startup attempt.
 *
 * Integrity failures get the reinstall instruction (a modified frozen
 * payload cannot be repaired at runtime — the gate is fail-closed on
 * purpose); every other startup error keeps the generic retry wording, since
 * those are the ones a retry can actually fix.
 */
export function startupFailureText(err: unknown): string {
  const problems = (err as { problems?: unknown } | null | undefined)?.problems;
  if (Array.isArray(problems) && problems.length > 0) {
    // [2506 F4] Do not promise the "complete" list: startupFailureLogLines
    // writes at most 50 entries (a 14k-file payload must not bloat shell.log),
    // so the copy names that bound instead of overclaiming.
    return `安装文件校验未通过：${summarizeIntegrityProblems(problems as StartupFailureProblem[])}。`
      + `请重新安装 ScienceDiscovery；点「打开日志」可查看明细（最多记录前 ${LOG_DETAIL_LIMIT} 条）。`;
  }
  const message = err instanceof Error ? err.message : String(err);
  const trimmed = message.length > 240 ? `${message.slice(0, 240)}…` : message;
  return `启动失败：${trimmed}。可点「重试」重新启动；若反复失败请打开日志查看原因。`;
}

/** Full per-file detail for shell.log (bounded — the banner stays short). */
export function startupFailureLogLines(err: unknown, limit: number = LOG_DETAIL_LIMIT): string[] {
  const problems = (err as { problems?: unknown } | null | undefined)?.problems;
  if (!Array.isArray(problems) || problems.length === 0) return [];
  const shown = (problems as StartupFailureProblem[]).slice(0, limit).map((p) => {
    const detail = p.kind === "size" && typeof p.expected === "number" && typeof p.actual === "number"
      ? ` expected=${p.expected} actual=${p.actual}`
      : "";
    return `  ${p.kind} ${p.path}${detail}`;
  });
  const rest = problems.length - shown.length;
  if (rest > 0) shown.push(`  … ${rest} more problem(s) — ${problems.length} total, ${shown.length} listed`);
  return shown;
}
