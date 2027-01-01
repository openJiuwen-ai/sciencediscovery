// Map start-stack / bootstrap output lines to loading-page stages.
// Pure string → stage mapping so the loading page can show a live
// "starting…" label instead of a blank window while the backend cold-starts.
//
// Sources of lines (all already piped through the shell's log()):
//   - start-stack.mjs `say()` → stderr → spawnStack prefixes "[stack:err] "
//   - bootstrap.ts first-run provisioning → "[sd-shell] first run: ..."

export interface LoadingStage {
  stage: string;
  text: string;
}

/** Ordered progress map: stage key → user-facing text. */
export const STAGE_TEXTS: Record<string, string> = {
  connect: "正在连接后端…",
  unpack: "正在准备运行环境（仅首次，约 1 分钟）…",
  // "precompile" is the rare fallback path (payload shipped cache-less);
  // normal installs skip it because the build precompiled everything.
  precompile: "正在预编译 Python 字节码（仅首次，可加快后续启动）…",
  stack: "正在启动服务栈…",
  runner: "正在启动运行器…",
  "memory-graph": "正在启动记忆图服务…",
  evolve: "正在启动演化服务…",
  jiuwenswarm: "正在后台启动智能体集群（不阻塞主界面，组件较大可能需要几分钟）…",
  adapter: "正在启动协议适配器…",
  api: "正在启动主服务，即将就绪…",
  agent: "正在等待智能体集群就绪，稍后即可对话…",
};

/** Daily cold-start sequence (no provisioning stages). */
export const STAGE_SEQUENCE = ["connect", "stack", "runner", "memory-graph", "evolve", "jiuwenswarm", "adapter", "api", "agent"] as const;
/**
 * First-run-only stages. Bytecode precompiling moved to build time
 * (assemble-backend.mjs ships __pycache__ with content-hash invalidation), so
 * the normal first run is just the unpack; "precompile" stays a valid stage
 * key for the fallback path but no longer occupies a numbered step.
 */
export const FIRST_RUN_STAGES = ["unpack"] as const;
const firstRunSequence = [STAGE_SEQUENCE[0], ...FIRST_RUN_STAGES, ...STAGE_SEQUENCE.slice(1)];
const progressOrder: readonly string[] = [...firstRunSequence.slice(0, 2), "precompile", ...firstRunSequence.slice(2)];

/** Logical order includes provisioning updates even when they have no numbered step. */
export function startupStageOrder(stage: string): number {
  return progressOrder.indexOf(stage);
}

/**
 * [3175] Loading-page stage delivery policy. A numbered/progress stage only
 * moves forward within one loading page; an "error" stage is terminal until
 * showLoading() resets the gate for the next attempt, so a late progress line
 * from a timed-out bootstrap can never clear the error class and hide Retry.
 * "slow" intentionally stays non-terminal: the background watch and a booting
 * stack may keep updating the page until it becomes healthy or fails.
 */
export interface LoadingStageGate {
  latestOrder: number;
  errorShown: boolean;
}

export function createLoadingStageGate(): LoadingStageGate {
  return { latestOrder: -1, errorShown: false };
}

export function resetLoadingStageGate(gate: LoadingStageGate): void {
  gate.latestOrder = -1;
  gate.errorShown = false;
}

export function acceptLoadingStage(gate: LoadingStageGate, stage: string): boolean {
  if (stage === "error") {
    gate.errorShown = true;
    return true;
  }
  if (gate.errorShown) return false;
  const order = startupStageOrder(stage);
  if (order >= 0) {
    if (order < gate.latestOrder) return false;
    gate.latestOrder = order;
  }
  return true;
}

/**
 * Rough per-stage seconds (SSD-class) for the "≈Xs left" hint. Estimates:
 * unpack runs a 16-way concurrent copy; the build-time precompile made the
 * first-run compile step a no-op.
 *
 * Only stages that block the usable window are summed into the countdown —
 * see backgroundStages(). The old jiuwenswarm + agent figures were measured
 * to agent-ready, which is not the moment the page hands over to the main UI.
 */
export const STAGE_ESTIMATE_SEC: Record<string, number> = {
  connect: 1,
  // First-run unpack dominates cold-install startup. Calibrated against
  // field timing: fresh install ≈ 135s end-to-end.
  unpack: 80,
  precompile: 20,
  stack: 1,
  runner: 1,
  "memory-graph": 2,
  evolve: 2,
  jiuwenswarm: 25,
  adapter: 2,
  api: 2,
  agent: 15,
};

/**
 * Stages that keep running AFTER the window is already usable — but only in
 * the lazy launch mode, which is why this is a function of the flag rather
 * than a constant.
 *
 * `jiuwenswarm` sits before `adapter`/`api` in STAGE_SEQUENCE purely for
 * display order. Whether it blocks the window depends on the stack's launch
 * mode:
 *
 *   - LAZY (SCIENCE_AGENT_LAZY_JIUWEN=1, set by the shell on win32 only):
 *     the agent cluster starts in the background and the shell swaps in the
 *     main UI on /api/health 200. `jiuwenswarm` never blocks the window, and
 *     `agent` is the readiness watch that keeps running after the swap.
 *   - NON-LAZY (macOS: IS_DARWIN never sets the flag): start-stack.mjs starts
 *     the adapter only after Promise.all(sidecarPromises), and jwStart is one
 *     of those promises. The adapter IS the ui origin loadUi waits for, so on
 *     macOS the window genuinely waits for the agent cluster.
 *
 * Counting the blocking set into a daily countdown is what made every daily
 * Windows start open with "about 51 seconds left" against a measured ~15s
 * ready path (issue #2335). Assuming the lazy set everywhere would be equally
 * wrong in the other direction — a macOS start would promise ~11s and then
 * overrun while the cluster comes up.
 *
 * The parameter is required on purpose: a default would silently pick one
 * mode for the other platform's callers.
 */
export function backgroundStages(lazyJw: boolean): readonly string[] {
  // `agent` is a background watch in both modes: it continues after the swap
  // (lazy) and after the adapter/API are already up (non-lazy).
  return lazyJw ? ["jiuwenswarm", "agent"] : ["agent"];
}

/** 1-based step number, total steps, and remaining-seconds estimate. */
export function stageProgress(
  stage: string,
  firstRun: boolean,
  lazyJw: boolean,
): { current: number; total: number; estimateSec: number } {
  const seq: readonly string[] = firstRun ? firstRunSequence : STAGE_SEQUENCE;
  const idx = seq.indexOf(stage);
  if (idx < 0) return { current: 0, total: seq.length, estimateSec: 0 };
  // Sum only the stages that actually block the window in this launch mode.
  // Selection is by "does this stage block readiness here", not by position:
  // jiuwenswarm is displayed before adapter/api but only blocks when the
  // stack is not lazy.
  const excluded = backgroundStages(lazyJw);
  const estimateSec = seq
    .slice(idx)
    .filter(s => !excluded.includes(s))
    .reduce((sum, s) => sum + (STAGE_ESTIMATE_SEC[s] ?? 0), 0);
  return { current: idx + 1, total: seq.length, estimateSec };
}

export interface LoadingCopy {
  heading: string;
  sub: string;
  hint: string;
}

/**
 * Static copy for the two very different launches that share this page
 * (issue #2335).
 *
 * A daily start does NOT provision Python or unpack anything — the runtime was
 * prepared at install time. Showing the first-run wording on every launch made
 * a routine restart read as "it is reinstalling everything", which is the
 * complaint in issue #2335 (symptom A of #1849). The stage line below was
 * already accurate ("starting the main service"), so only this static header
 * contradicted it.
 *
 * The daily subtitle's "十几秒" claim is only made in the lazy launch mode,
 * where the measured ready path is ~15s and the window does not wait for the
 * agent cluster. A non-lazy macOS start does wait for it, so that variant
 * promises no duration at all — the live countdown carries the estimate.
 *
 * Both parameters are required so no caller can silently pick the wrong
 * platform/mode variant (lazyJw) or a default mode.
 */
export function loadingCopy(firstRun: boolean, platform: string, lazyJw: boolean): LoadingCopy {
  if (!firstRun) {
    // Neither daily variant may say 「首次」: a daily start IS every launch, and
    // putting first-run language back on this screen is exactly the defect
    // issue #2335 exists to remove. The non-lazy variant also names no
    // duration, because there the window waits for the agent cluster and no
    // fixed number would hold.
    return {
      heading: "正在启动本地服务",
      sub: lazyJw
        ? "正在拉起本地服务，通常十几秒即可进入工作台。"
        : "正在拉起本地服务，进入工作台前需要等智能体集群就绪。",
      hint: "启动期间可以最小化窗口，服务准备好后会自动进入。",
    };
  }
  // Owner wording (2026-12-22, second revision): the first-run subtitle names
  // "a few minutes" and adds the disk-speed / antivirus-scan caveat. macOS
  // still notes its built-in sandbox instead of naming extra dependencies.
  const sub = platform === "darwin"
    ? "首次启动需要准备运行时（Python 环境与依赖），可能需要几分钟，依赖磁盘速度与杀毒扫描。无需安装任何其他依赖（沙箱为 macOS 内置）。"
    : "首次启动需要准备运行时（Python 环境与依赖），可能需要几分钟，依赖磁盘速度与杀毒扫描。";
  return {
    heading: "正在准备工作环境",
    sub,
    hint: "启动期间可以最小化窗口，首次准备环境不会中断。",
  };
}

/** say() literals from scripts/start-stack.mjs (contract with the stack script). */
const STACK_LINES: Array<[RegExp, string]> = [
  [/Starting the sandbox runner daemon/, "runner"],
  [/Starting the memory-graph service/, "memory-graph"],
  [/Starting the evolve service/, "evolve"],
  [/JiuwenSwarm is not running; starting it/, "jiuwenswarm"],
  [/Starting the adapter on port/, "adapter"],
  [/Starting the control API/, "api"],
];

/**
 * Parse one shell log line into a loading stage, or null when it carries no
 * stage information (the common case — service logs, warnings, etc.).
 * Never throws: unknown lines are simply not stages.
 */
export function stackLineToStage(line: string): LoadingStage | null {
  // jiuwenswarm.mjs's wait-loop heartbeat (every 15s): surfaces elapsed
  // seconds on the loading page so a slow/hung start is visible instead of a
  // frozen "step 8/10, ~19s left".
  const wait = /JiuwenSwarm: still starting \((\d+)s elapsed, probe #(\d+)\)/.exec(line);
  if (wait) {
    return { stage: "jiuwenswarm", text: `智能体集群启动中… 已等 ${wait[1]}s（第 ${wait[2]} 次探测），组件较大属正常` };
  }
  // Pre-loop phase heartbeats: the pre-check and patch-verify steps run
  // BEFORE the probe loop and can take minutes on a cold machine with zero
  // output (observed in the field: step 8/10 frozen-looking with no probe
  // count). Same silence class as above.
  if (/JiuwenSwarm: pre-checking instance status/.test(line)) {
    return { stage: "jiuwenswarm", text: "智能体集群：预检实例状态（冷机需数分钟，请稍候）…" };
  }
  if (/JiuwenSwarm: verifying compatibility patches/.test(line)) {
    return { stage: "jiuwenswarm", text: "智能体集群：校验兼容补丁（冷机需数分钟，请稍候）…" };
  }
  // init + applyConfig complete the pre-loop coverage — they were the last
  // silent steps before the probe loop (seen locally: applyConfig failed
  // fast but the wizard still looked frozen for 654s).
  if (/JiuwenSwarm: initializing instance workspace/.test(line)) {
    return { stage: "jiuwenswarm", text: "智能体集群：正在初始化实例工作区（冷机需数分钟，请稍候）…" };
  }
  if (/JiuwenSwarm: applying instance config/.test(line)) {
    return { stage: "jiuwenswarm", text: "智能体集群：正在写入实例配置…" };
  }
  for (const [pattern, stage] of STACK_LINES) {
    if (pattern.test(line)) return { stage, text: STAGE_TEXTS[stage] };
  }
  if (/first run: unpacking/.test(line)) return { stage: "unpack", text: STAGE_TEXTS.unpack };
  if (/first run: precompiled bytecode/.test(line)) return { stage: "precompile", text: STAGE_TEXTS.precompile };
  return null;
}

/**
 * First-run provisioning lines that should override the stage's
 * default text with live sub-progress (unpack percentage / per-venv
 * precompile results), so the two longest stages visibly move. Contract with
 * bootstrap.ts's log() calls. Null for everything else.
 */
export function provisioningLineToStage(line: string): LoadingStage | null {
  // Note: patterns are substring matches (no ^) — the shell's log() prefixes
  // lines with "[sd-shell] ", same contract as stackLineToStage.
  let m = /first run: unpack (\d+)% \((\d+)\/(\d+) files\)/.exec(line);
  if (m) return { stage: "unpack", text: `正在解包运行环境… ${m[1]}%（${m[2]}/${m[3]} 个文件）` };
  if (/first run: unpack complete/.test(line)) return { stage: "unpack", text: "运行环境解包完成" };
  m = /first run: precompiled bytecode for (.+?) \((\d+)s\)/.exec(line);
  if (m) return { stage: "precompile", text: `字节码预热完成：${m[1]}（${m[2]}s）` };
  // compileall exit 1 = partial success (Windows 260-char limit) —
  // surface it as progress, not as a scary "failed".
  m = /first run: precompile partially done for (.+?) \((\d+)s;/.exec(line);
  if (m) return { stage: "precompile", text: `字节码预热部分完成：${m[1]}（${m[2]}s，其余首启时自动编译）` };
  return null;
}

/** Parse one shell log line into its loading stage (provisioning wins over
 *  the generic stack matcher), or null when the line carries no stage. */
export function lineToLoadingStage(line: string): LoadingStage | null {
  return provisioningLineToStage(line) ?? stackLineToStage(line);
}
