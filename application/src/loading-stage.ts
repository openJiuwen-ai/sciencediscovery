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

/**
 * Rough per-stage seconds (SSD-class) for the "≈Xs left" hint. Estimates:
 * unpack runs a 16-way concurrent copy; the build-time precompile made the
 * first-run compile step a no-op.
 *
 * [copy-first/daily] `jiuwenswarm` and `agent` are deliberately NOT in this
 * table. They run in the background: the shell swaps the loading page for the
 * main UI as soon as /api/health returns 200 (main.ts loadUi), so neither is on
 * the "double-click to usable window" path. Counting them made every daily
 * start open with "about 51 seconds left" while the measured cost is ~15s.
 * stageProgress therefore sums only up to `api` — see READY_PATH_LAST_STAGE.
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

/** The last stage on the "window becomes usable" path: /api/health 200. */
export const READY_PATH_LAST_STAGE = "api";

/**
 * Stages that keep running AFTER the window is already usable.
 *
 * `jiuwenswarm` sits before `adapter`/`api` in STAGE_SEQUENCE purely for
 * display order, but the shell starts the agent cluster in the background
 * (SCIENCE_AGENT_LAZY_JIUWEN) and swaps in the main UI on the health 200 —
 * it never waits for it. `agent` is the readiness watch that continues after
 * the swap. Summing either into the countdown is what made every daily start
 * open with "about 51 seconds left" against a measured ~15s ready path.
 */
export const BACKGROUND_STAGES: readonly string[] = ["jiuwenswarm", "agent"];

/** 1-based step number, total steps, and remaining-seconds estimate. */
export function stageProgress(stage: string, firstRun: boolean): { current: number; total: number; estimateSec: number } {
  const seq: string[] = firstRun ? [...FIRST_RUN_STAGES, ...STAGE_SEQUENCE] : [...STAGE_SEQUENCE];
  const idx = seq.indexOf(stage);
  if (idx < 0) return { current: 0, total: seq.length, estimateSec: 0 };
  // Sum only the stages that actually block the window. Selection is by
  // "does this stage block readiness", not by position: jiuwenswarm is
  // displayed early but runs in the background.
  const estimateSec = seq
    .slice(idx)
    .filter(s => !BACKGROUND_STAGES.includes(s))
    .reduce((sum, s) => sum + (STAGE_ESTIMATE_SEC[s] ?? 0), 0);
  return { current: idx + 1, total: seq.length, estimateSec };
}

export interface LoadingCopy {
  heading: string;
  sub: string;
  hint: string;
}

/**
 * Static copy for the two very different launches that share this page.
 *
 * A daily start does NOT provision Python or unpack anything — the runtime was
 * prepared at install time. Showing the first-run wording on every launch made
 * a routine restart read as "it is reinstalling everything", which is the
 * complaint in issue #1849 (its symptom A). The stage line below was already
 * accurate ("starting the main service"), so only this static header
 * contradicted it.
 *
 * Deliberately no fixed second count in the daily copy: the measured
 * ready-path cost is ~15s on a first launch and less on a warm one, and the
 * in-page countdown already carries a live estimate. Naming a number here
 * would go stale the moment a machine differs.
 */
export function loadingCopy(firstRun: boolean, platform?: string): LoadingCopy {
  if (!firstRun) {
    return {
      heading: "正在启动 ScienceDiscovery",
      sub: "正在拉起本地服务，通常十几秒即可进入工作台。",
      hint: "启动期间可以最小化窗口，服务准备好后会自动进入。",
    };
  }
  // macOS ships its sandbox with the OS, so the Windows-only antivirus caveat
  // is replaced with that advantage on the one screen every first-run user
  // stares at while the environment provisions.
  const sub = platform === "darwin"
    ? "首次启动需要准备运行时（Python 环境与依赖），可能需要几分钟到十几分钟，取决于磁盘速度。无需安装任何其他依赖（沙箱为 macOS 内置）。"
    : "首次启动需要准备运行时（Python 环境与依赖），可能需要几分钟到十几分钟，取决于磁盘速度与杀毒软件。";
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
