// Unit tests for the loading-stage line parser.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  backgroundStages, FIRST_RUN_STAGES, loadingCopy, provisioningLineToStage, STAGE_ESTIMATE_SEC, STAGE_SEQUENCE,
  STAGE_TEXTS, stackLineToStage, stageProgress,
} from "../src/loading-stage.ts";

test("maps start-stack say() lines (with the [stack:err] prefix) to stages", () => {
  assert.deepEqual(stackLineToStage("[stack:err] Starting the sandbox runner daemon..."), {
    stage: "runner", text: STAGE_TEXTS.runner,
  });
  assert.deepEqual(stackLineToStage("[stack:err] Starting the memory-graph service..."), {
    stage: "memory-graph", text: STAGE_TEXTS["memory-graph"],
  });
  assert.deepEqual(stackLineToStage("[stack:err] Starting the evolve service..."), {
    stage: "evolve", text: STAGE_TEXTS.evolve,
  });
  assert.deepEqual(stackLineToStage(
    "[stack:err] JiuwenSwarm is not running; starting it (node scripts/jiuwenswarm.mjs start)...",
  ), { stage: "jiuwenswarm", text: STAGE_TEXTS.jiuwenswarm });
  // Lazy background start uses the same stage but wording makes it
  // clear the main UI is no longer blocked on JiuwenSwarm.
  assert.match(STAGE_TEXTS.jiuwenswarm, /后台/);
  assert.deepEqual(stackLineToStage("[stack:err] Starting the adapter on port 4310 (legacy API on 4410)..."), {
    stage: "adapter", text: STAGE_TEXTS.adapter,
  });
  assert.deepEqual(stackLineToStage("[stack:err] Starting the control API..."), {
    stage: "api", text: STAGE_TEXTS.api,
  });
});

test("maps bootstrap first-run provisioning to the unpack stage", () => {
  assert.deepEqual(
    stackLineToStage("[sd-shell] first run: unpacking bundled Python environments into E:\\data\\envs"),
    { stage: "unpack", text: STAGE_TEXTS.unpack },
  );
  assert.deepEqual(
    stackLineToStage("[sd-shell] first run: precompiled bytecode for gateway venv (12s)"),
    { stage: "precompile", text: STAGE_TEXTS.precompile },
  );
});

test("maps the jiuwenswarm wait-loop heartbeat to live stage text", () => {
  // Contract with scripts/jiuwenswarm.mjs's probe-loop progress line:
  // emitted every 15s while waiting for the gateway, so a cold/hung start
  // shows elapsed seconds instead of a frozen step 8/10.
  assert.deepEqual(
    stackLineToStage("[stack:err] JiuwenSwarm: still starting (45s elapsed, probe #23)..."),
    { stage: "jiuwenswarm", text: "智能体集群启动中… 已等 45s（第 23 次探测），组件较大属正常" },
  );
  assert.equal(stackLineToStage("JiuwenSwarm: still starting (0s elapsed, probe #1)...").stage, "jiuwenswarm");
});

test("maps the jiuwenswarm pre-loop phase heartbeats (field gap 2026-10-17: step 8/10 frozen with no probe count)", () => {
  // Contract with scripts/jiuwenswarm.mjs's pre-check / patch-verify lines:
  // these steps run BEFORE the probe loop and can take minutes on a cold
  // machine — without mapped text the loading page looks frozen at 8/10.
  assert.equal(
    stackLineToStage("[stack:err] JiuwenSwarm: pre-checking instance status (cold machine: this can take a few minutes)...")?.stage,
    "jiuwenswarm",
  );
  assert.match(
    String(stackLineToStage("JiuwenSwarm: pre-checking instance status (cold machine: this can take a few minutes)...")?.text),
    /预检实例状态/,
  );
  assert.match(
    String(stackLineToStage("JiuwenSwarm: verifying compatibility patches (cold machine: this can take a few minutes)...")?.text),
    /校验兼容补丁/,
  );
});

test("maps the init/applyConfig heartbeats (last pre-loop silence, acid test 2026-10-17)", () => {
  // Contract with scripts/jiuwenswarm.mjs: init and applyConfig were the last
  // steps before the probe loop with zero output — a failure there froze the
  // wizard's step 8 for the whole budget with no feedback.
  const init = stackLineToStage(
    '[stack:err] JiuwenSwarm: initializing instance workspace "sciencediscovery" (cold machine: this can take a few minutes)...',
  );
  assert.equal(init?.stage, "jiuwenswarm");
  assert.match(String(init?.text), /初始化实例/);
  const cfg = stackLineToStage("[stack:err] JiuwenSwarm: applying instance config...");
  assert.equal(cfg?.stage, "jiuwenswarm");
  assert.match(String(cfg?.text), /写入实例配置/);
});

test("non-stage lines return null (service logs, warnings, later first-run lines)", () => {
  assert.equal(stackLineToStage("[stack] INFO [api] event=service_started"), null);
  assert.equal(stackLineToStage("[stack:err] WARNING: local compute is unavailable"), null);
  assert.equal(stackLineToStage("[sd-shell] first run: bundled environments ready"), null);
  assert.equal(stackLineToStage("[sd-shell] first run: pointed _editable_impl at the bundled backend"), null);
  assert.equal(stackLineToStage(""), null);
});

test("every mapped stage has user-facing text", () => {
  for (const stage of ["connect", "unpack", "precompile", "stack", "runner", "memory-graph", "evolve", "jiuwenswarm", "adapter", "api"]) {
    assert.ok(STAGE_TEXTS[stage], `missing text for stage ${stage}`);
    assert.ok(STAGE_TEXTS[stage].length > 0);
  }
});

test("the daily and first-run sequences list every stage exactly once", () => {
  assert.equal(new Set(STAGE_SEQUENCE).size, STAGE_SEQUENCE.length);
  assert.equal(new Set([...FIRST_RUN_STAGES, ...STAGE_SEQUENCE]).size, FIRST_RUN_STAGES.length + STAGE_SEQUENCE.length);
  for (const stage of STAGE_SEQUENCE) assert.ok(STAGE_TEXTS[stage]);
  for (const stage of FIRST_RUN_STAGES) assert.ok(STAGE_TEXTS[stage]);
});

test("stageProgress: lazy daily run — 9 steps, 1-based, estimate excludes background stages", () => {
  // [issue #2335] In the lazy launch mode (win32) the agent cluster starts in
  // the background, so the estimate excludes jiuwenswarm + agent and tracks
  // the measured ready path instead of the old 51s.
  // Blocking sum = connect+stack+runner+memory-graph+evolve+adapter+api
  //               = 1+1+1+2+2+2+2 = 11
  const connect = stageProgress("connect", false, true);
  assert.deepEqual({ current: connect.current, total: connect.total }, { current: 1, total: 9 });
  assert.equal(connect.estimateSec, 11);
  const api = stageProgress("api", false, true);
  assert.equal(api.current, 8);
  assert.equal(api.total, 9);
  // "api" is no longer the final stage; "agent" follows it but is background.
  assert.equal(api.estimateSec, STAGE_ESTIMATE_SEC.api);
});

test("stageProgress: non-lazy daily run keeps jiuwenswarm on the blocking path", () => {
  // macOS never sets SCIENCE_AGENT_LAZY_JIUWEN, so start-stack.mjs starts the
  // adapter (the ui origin loadUi waits for) only AFTER Promise.all(sidecars),
  // and jwStart is one of them. Excluding jiuwenswarm there would promise ~11s
  // on a start whose own ready path includes the cluster.
  const connect = stageProgress("connect", false, false);
  assert.equal(connect.estimateSec, 11 + STAGE_ESTIMATE_SEC.jiuwenswarm);
  // The two modes must differ by exactly the cluster's own estimate.
  assert.equal(
    connect.estimateSec - stageProgress("connect", false, true).estimateSec,
    STAGE_ESTIMATE_SEC.jiuwenswarm,
  );
  // Standing on the jw stage in non-lazy mode still owes adapter + api after it.
  assert.equal(
    stageProgress("jiuwenswarm", false, false).estimateSec,
    STAGE_ESTIMATE_SEC.jiuwenswarm + STAGE_ESTIMATE_SEC.adapter + STAGE_ESTIMATE_SEC.api,
  );
});

test("backgroundStages follows the launch mode; agent is background in both", () => {
  assert.deepEqual([...backgroundStages(true)], ["jiuwenswarm", "agent"]);
  assert.deepEqual([...backgroundStages(false)], ["agent"]);
  // jiuwenswarm is displayed before adapter/api but only blocks when non-lazy.
  assert.ok(STAGE_SEQUENCE.indexOf("jiuwenswarm") < STAGE_SEQUENCE.indexOf("api"));
  // agent continues after the swap in both modes.
  assert.ok(backgroundStages(true).includes("agent"));
  assert.ok(backgroundStages(false).includes("agent"));
  // Both stages keep their own estimates for the live stage text.
  assert.ok(STAGE_ESTIMATE_SEC.jiuwenswarm > 0);
  assert.ok(STAGE_ESTIMATE_SEC.agent > 0);
  assert.equal(stageProgress("agent", false, true).estimateSec, 0);
  assert.equal(stageProgress("agent", false, false).estimateSec, 0);
});

test("stageProgress: first run — connect before provisioning, 10 steps (precompile moved to build time)", () => {
  const totalLazy = 80 + 11;    // unpack + the lazy blocking sum
  const totalNonLazy = 80 + 36; // unpack + the non-lazy blocking sum
  // current main puts connect BEFORE unpack in the first-run sequence.
  assert.deepEqual(stageProgress("connect", true, true), { current: 1, total: 10, estimateSec: totalLazy });
  assert.deepEqual(stageProgress("unpack", true, true), {
    current: 2, total: 10, estimateSec: totalLazy - STAGE_ESTIMATE_SEC.connect,
  });
  assert.deepEqual(stageProgress("unpack", true, false), {
    current: 2, total: 10, estimateSec: totalNonLazy - STAGE_ESTIMATE_SEC.connect,
  });
  assert.equal(stageProgress("api", true, true).total, 10);
});

test("stageProgress: unknown stage reports current 0 and no estimate", () => {
  assert.deepEqual(stageProgress("nope", false, true), { current: 0, total: 9, estimateSec: 0 });
  assert.deepEqual(stageProgress("nope", true, true), { current: 0, total: 10, estimateSec: 0 });
});

// --- Provisioning sub-progress lines → live stage text -----------------

test("provisioningLineToStage surfaces unpack percentage as live text", () => {
  assert.deepEqual(
    provisioningLineToStage("[sd-shell] first run: unpack 40% (15230/38075 files)"),
    { stage: "unpack", text: "正在解包运行环境… 40%（15230/38075 个文件）" },
  );
  assert.deepEqual(
    provisioningLineToStage("[sd-shell] first run: unpack complete"),
    { stage: "unpack", text: "运行环境解包完成" },
  );
});

test("provisioningLineToStage surfaces per-target precompile results", () => {
  assert.deepEqual(
    provisioningLineToStage("[sd-shell] first run: precompiled bytecode for gateway venv (12s)"),
    { stage: "precompile", text: "字节码预热完成：gateway venv（12s）" },
  );
});

test("provisioningLineToStage ignores everything else", () => {
  assert.equal(provisioningLineToStage("[sd-shell] first run: unpacking bundled Python environments into E:\\data\\envs"), null);
  assert.equal(provisioningLineToStage("[sd-shell] first run: bundled environments ready"), null);
  assert.equal(provisioningLineToStage("[sd-shell] first run: warning — bytecode precompile failed for gateway venv: boom"), null);
  assert.equal(provisioningLineToStage("[stack:err] Starting the control API..."), null);
  assert.equal(provisioningLineToStage(""), null);
});

test("provisioningLineToStage surfaces partial precompile results as progress, not failure", () => {
  // compileall exit 1 on the 260-char path limit is a partial success.
  assert.deepEqual(
    provisioningLineToStage(
      "[sd-shell] first run: precompile partially done for jw venv (45s; skipped files compile lazily on first launch — normal on Windows)",
    ),
    { stage: "precompile", text: "字节码预热部分完成：jw venv（45s，其余首启时自动编译）" },
  );
});

// --- First-run vs daily loading page copy (issue #2335) --------------------

test("no daily copy variant claims a first run", () => {
  // The regression this guards: every restart showed the first-run wording,
  // so a routine restart read as if the whole runtime were being installed.
  // Checked across EVERY daily variant: the non-lazy macOS copy is also a
  // daily start (it is every launch there).
  const variants: Array<[string, ReturnType<typeof loadingCopy>]> = [
    ["lazy win32", loadingCopy(false, "win32", true)],
    ["non-lazy darwin", loadingCopy(false, "darwin", false)],
    ["non-lazy win32", loadingCopy(false, "win32", false)],
  ];
  for (const [label, daily] of variants) {
    for (const text of [daily.heading, daily.sub, daily.hint]) {
      assert.doesNotMatch(text, /首次/, `${label}: must not say 首次`);
      assert.doesNotMatch(text, /Python/, `${label}: must not mention Python`);
      assert.doesNotMatch(text, /运行时/, `${label}: must not mention 运行时`);
      assert.doesNotMatch(text, /几分钟|十几分钟/, `${label}: must not promise minutes`);
      // Any duration claim must be a real one: "十几秒" is fine, a number is not.
      assert.doesNotMatch(text, /\d+\s*(秒|分钟)/, `${label}: must not name a fixed countdown`);
    }
    // It must still say what is happening — issue #2335 acceptance wording.
    assert.match(daily.heading, /正在启动本地服务/, `${label}: heading states the action`);
    assert.match(daily.sub, /本地服务/, `${label}: subtitle names the local service`);
  }
});

test("daily copy: only the lazy variant promises a duration; the non-lazy one names the agent wait", () => {
  const lazy = loadingCopy(false, "win32", true);
  const nonLazy = loadingCopy(false, "darwin", false);
  assert.match(lazy.sub, /十几秒/);
  assert.match(lazy.sub, /本地服务/);
  assert.doesNotMatch(nonLazy.sub, /十几秒/);
  assert.doesNotMatch(nonLazy.sub, /\d+\s*(秒|分钟)/);
  assert.match(nonLazy.sub, /智能体集群/);
  assert.equal(lazy.heading, nonLazy.heading);
  assert.equal(lazy.hint, nonLazy.hint);
});

test("first-run copy keeps the provisioning language plus the disk-speed and antivirus-scan caveat", () => {
  const win = loadingCopy(true, "win32", true);
  assert.match(win.heading, /准备工作环境/);
  assert.match(win.sub, /首次/);
  assert.match(win.sub, /Python/);
  assert.match(win.sub, /运行时/);
  assert.match(win.sub, /几分钟/);
  assert.match(win.sub, /依赖磁盘速度与杀毒扫描/);
  assert.doesNotMatch(win.sub, /十几分钟/);
  assert.doesNotMatch(win.sub, /杀毒软件/);
  assert.match(win.hint, /首次/);
});

test("first-run copy on macOS keeps the caveat sentence plus the built-in sandbox note", () => {
  const mac = loadingCopy(true, "darwin", false);
  assert.match(mac.sub, /首次/);
  assert.match(mac.sub, /几分钟/);
  assert.match(mac.sub, /依赖磁盘速度与杀毒扫描/);
  assert.doesNotMatch(mac.sub, /十几分钟/);
  assert.match(mac.sub, /macOS 内置/);
  assert.doesNotMatch(mac.sub, /杀毒软件/);
  // Same first-run heading on both platforms.
  assert.equal(mac.heading, loadingCopy(true, "win32", true).heading);
  assert.equal(mac.hint, loadingCopy(true, "win32", true).hint);
});

test("the two copies are genuinely different", () => {
  const daily = loadingCopy(false, "win32", true);
  const first = loadingCopy(true, "win32", true);
  assert.notEqual(daily.heading, first.heading);
  assert.notEqual(daily.sub, first.sub);
  assert.notEqual(daily.hint, first.hint);
});
