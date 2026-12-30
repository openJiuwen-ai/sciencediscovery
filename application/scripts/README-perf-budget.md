# perf-budget — CI timing guards

耗时看护门禁：把壳（shell）/ start-stack（stack）/ jiuwenswarm（jw）/
首对话 api 域共 **四域**已打好的 `[SD-PERF]` / `[perf]` / `[warmup]`
毫秒打点，变成可判定的两层预算（挂死预算 + 回归预算）。设计文档见
`mac-design` 仓 `perf-guard/design/P1_耗时看护体系设计.md` §4。

## 一分钟上手

```bash
# 本地一键七指标（macOS，对现成 DMG 跑全链：安装时长→包大小→
# 三轮冒烟（无数据冷启/有数据冷启/热启）→卸载残留→提示词数量→HTML 报告，约 5 分钟）
bash scripts/perf-local-metrics.sh --dmg <path-to-DMG>
#   DMG 缺省依次找 application/release/*-mac*.dmg、$SD_PERF_DMG_DIR
#   --skip-smoke        只跑安装时长+包大小+报告（快速模式）
#   输出 release/perf-local/<时间戳>/（D3 JSON + 各门禁日志 + win安装包性能报告.html）
#   冒烟需 App 未在运行（Electron 单实例锁）；单门禁失败不中断链

# 判定一份 shell.log（出包冒烟后跑；退出码 0=过 / 1=挂死 / 2=用法错 / 3=零判定行）
node scripts/perf-gate.mjs ~/Library/Logs/sd-shell/shell.log

# CI / 脚本消费
node scripts/perf-gate.mjs <log> --json
node scripts/perf-gate.mjs <log> --fail-on-regression   # 发布跑或两连击时用
node scripts/perf-gate.mjs <log> --hang-only             # CI 机器无本机基线时

# 单测（96 项，fixture 钉死 2026-11-24 真机实数；含 ⑤b 后续对话切窗 10 项、G1/G3/G4 Hyperbot 行 6 项、sidecar 结算 1 项、PR #2603 评审回归 3 项、⑦ prompt-size 3 项）
node --experimental-strip-types --no-warnings --test test/perf-budget.test.ts
```

## 机制（四件怎么配合）

```text
shell.log ──parse-perf-timeline.mjs──▶ 事件流（按 module-load 切会话，
                                        provisioning 标记分 first/warm 档）
              │
              ▼ 事件对差值（同域减 offset；跨域用 ISO 墙钟）
        {component: durationMs}
              │
              ▼ perf-verdict.mjs + perf-budget.json
        六态判定：ok / regression / hang / blocked（从属归因）/ skipped（合法禁用）
                  / misordered（事件对顺序颠倒超阈值）
              │
              ▼ perf-gate.mjs（CLI）
        报告 + 退出码（hang=1、misordered=1；regression 默认 warn=0，
        --fail-on-regression 或两连击时=1）
```

### 判定规则

| 判定 | 条件 | 后果 |
| --- | --- | --- |
| `ok` | 两层线内 | — |
| `regression` | 超 `baselineMs × 1.4` 但未超 `hangMs` | **warn**（退出码仍 0）；连续第 2 次由外层升为 fail |
| `hang` | 超 `hangMs`；**或事件对缺失**（ready/healthy 行从未出现） | **fail**（退出码 1，带缺失事件归因） |
| `blocked` | 事件对缺失**仅因上游组件挂死**（如 jw 没起来 → AGENT-READY 不会发） | 归因到**根**（`BLK ... blocked by jw-ready`——报根因不报中间跳，F6），不重复计数 |
| `skipped` | 组件被合法禁用——会话里有栈侧显式 `*-skipped` 打点（F7：`SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE=0` 等文档化配置）；**或这一行本来就不适用于本次启动**（SD-PERF-③：屏幕不符 / 没走向导） | 可见不判定（`SKP ...`），不算 hang |
| `misordered` | 事件对两半都在，但**顺序颠倒超过 `OUT_OF_ORDER_JITTER_MS`（1s）**——两个事件不可能同属这一行声称测量的那次启动 | **fail**（退出码 1），`durationMs` 报 `null` 不报数；1s 以内的颠倒仍算并发抖动，报 `ok` 带绝对值（F13） |

**退出码**：0 过 / 1 有 hang 或 misordered / 2 用法错 / **3 会话存在但零判定行**（什么都没测到——reuse / wizard 路径目前不发 kind 标记，属覆盖缺口信号而非通过）。

规则细节：

- **缺失即挂死**：组件的 healthy 事件没到，本身就是挂死信号——判
  hang 而不是放过（W25 教训：门禁全绿但用户等几分钟的形态不允许
  重现）。
- **零判定 = exit 3**：一个没测到任何东西的 run 不允许报绿（同 W25
  形态的 CI 版）。
- **分档判定**：`first`（首启）与 `warm`（热启短路）用各自预算表；
  混档必误报。识别不了档位（reuse/wizard 路径无标记）报 note 拒猜。
- **从属归因**：`BLOCKED_BY` 表实现（`jw-ready → agent-ready → warmup-done`
  传递闭包求根）——一次 jw 挂死只红一条，级联行标 blocked；
  `agent-ready` 的 180s 与运行时常量 `AGENT_READY_TIMEOUT_MS` 对齐
  （单测从 `src/main.ts` 读源码钉死耦合）。**界面那两行不在这条链上**：
  `main.ts` 把 `void loadUi(...)` 与 `watchAgentReady(...)` 并排调用，
  jw 挂死不挡界面加载，所以 `ui-ready` / `shell-ui` 不会因集群卡住而变红；
  两行都止于同一个 `UI-PAINTED`，故「界面从没出图」只红一条
  （`ui-ready` 持根，`shell-ui` 报 blocked by `ui-ready`）。
- **无基线的预算行**：打点晚于 2026-11-24 那份日志的组件
  （`ui-ready`，以及重新配对后的 `shell-ui`）只有 `hangMs`、没有
  `baselineMs`。这种行只判挂死层并在 note 里说明缺哪一层，**不报
  绿色 `ok`**——`ok` 声称两层都过了，而它只过了一层。旧实现里
  `Math.round(undefined * 1.4)` 是 `NaN`、`durationMs > NaN` 恒假，
  于是无基线的行会穿着 `ok` 悄悄通过，正是这一层要拒绝的
  「看着像测过、其实没意义」。
- **顺序颠倒分两档**（F13）：两个并发发射器可能任意顺序落地
  （实测相隔 2ms），所以 1s 以内的颠倒按抖动处理、报 `ok` 带绝对值；
  超过 `OUT_OF_ORDER_JITTER_MS` 则判 `misordered`、不报数。旧实现对
  任意幅度的颠倒都吸收成绿色 `ok`，一份真机日志里事件对颠倒了
  10.5 秒，被印成「10.5s，ok」——一个读起来像「渲染慢但健康」、
  实际从未被判定过的数。
- **copy 路径豁免**（原 warm unpack 豁免推广）：unpack 对缺失时看
  **证据而非档位**——会话里有 `bootstrap short-circuit` 或
  `bootstrap in-place-fix-enter`（win32 in-place 分支在 unpack 之前
  return）即豁免；provisioning=true + in-place 的健康 win32 首启不会
  误报。
- **两次冷启动是两行、两个口径**（SD-PERF-③）：`UI-PAINTED` 行带
  `screen=setup|ready` 标签（主进程白名单后写日志），`ui-ready` 只认
  工作台（`screen=ready`），新增的 `wizard-ui-ready` 量
  「正在准备工作环境」→「选择一个模型提供方」（`startupFlow-enter` →
  `UI-PAINTED screen=setup`，**B 口径 2026-12-16 用户确认**；起点与 ④
  同源，靠终点屏幕区分两种启动）。手工掐秒表的两段是：

  | 口径 | 手测 | 起点 | 终点 | 门禁行 |
  | --- | --- | --- | --- | --- |
  | 有数据冷启动 | 15.04s | 「正在准备工作环境」= `startupFlow-enter` | 对话界面 | `ui-ready` |
  | 无用户数据冷启动 | 18s（B 口径复算 11.4s） | 「正在准备工作环境」= `startupFlow-enter` | 「选择一个模型提供方」= `UI-PAINTED screen=setup` | `wizard-ui-ready` |

  B 口径把起点从 `wizard-next-click` 移到 `startupFlow-enter`：`main.ts`
  的 `startupFlow()` 开头先 `startupFlowEnteredAt ??= Date.now();
  SD_PERF("startupFlow-enter")` 紧接 `void showLoading()`，与「正在准备
  工作环境」加载页出现同步；而 `wizard-next-click` 打在 confirm handler
  **顶部**，之后还有目录探测/创建才轮到 `startupFlow`，按用户口径
  「从加载页到配置页」的起点应为加载页。屏幕不符时报 `notApplicable`
  → `skipped`，**不报 hang**（否则每次健康启动都红）；缺
  `startupFlow-enter` 的老日志/夹具走 `wizardOnly` 兜底（notApplicable，
  不误红）。旧日志的 `UI-PAINTED` 没有标签时仍被接受并打 `unlabelled`
  标记——14 天历史链还要读它们，但那行会说明终点屏幕未经确认。
  `wizard-ui-ready` 与 `ui-ready` / `agent-ready` 的窗口高度重叠，故和
  `ui-ready` 一样不进 ③④ 卡片的合计。
- **两条冷启动各需各的前提，冒烟因此是三轮**（SD-PERF-③）：落屏由两个
  正交维度决定——`wizard-state.json` 在不在（决定 shell 向导开不开）与
  catalog 里有没有模型（`bootstrap.ts` 的 `resolveCatalog` 只在
  `profiles[0] === undefined` 时回 `boot: "setup"`）。所以

  | 轮次 | wizard-state | catalog | 落屏 | 量的行 |
  | --- | --- | --- | --- | --- |
  | round 0 | 删掉 | 空（独立数据目录） | `setup` | `wizard-ui-ready` = ③ 无数据冷启动 |
  | round 1 | 预置 `step=done` | 预置 legacy `catalog.json` | `ready` | `ui-ready` = ③ 有数据冷启动 |
  | round 2 | 同 round 1 | 同 round 1 | `ready` | `ui-ready` = ④ 热启动 |

  **round 1 预置 catalog 是必需的，不是冗余**：不预置时 round 1 用全新
  数据目录（catalog 空）会落到 `setup` 屏，而 `ui-ready` 只认 `ready`——
  于是 `ui-ready` 变 `notApplicable`，**CI 每天两条 ③ 一条都量不出来**，
  且 `notApplicable` 判 `skipped` 不判 hang，不报警。
  round 0 的「下一步」由 `scripts/click-wizard-next.mjs` 走 CDP 送达
  （驱动渲染进程自己的 click handler）——B 口径下 ③ 的起点是
  `startupFlow-enter`，不再依赖点击打点，但点击仍要走完向导才能让
  `UI-PAINTED screen=setup` 出现；键盘 Enter 对该页无效
  （`type="button"`、无 `<form>`、无 keydown 监听）、`SendMessage(BM_CLICK)`
  只作用于原生 `#32770` 控件、直接调 IPC 会跳过页面自己的
  `if (!lastCheckOk) return` 守卫——三条都被排除，理由见该文件头部。
  round 0 的数据目录走 `SCIENCE_DISCOVERY_DATA_DIR` 并在结束后按原值恢复，
  否则向导页会预填真实用户目录，冒烟的点击会从 throwaway 给它做
  provisioning。`SD_SMOKE_NO_WIZARD_ROUND=1` 可只跳过 round 0。
- **hang-only 模式**（`--hang-only`）：CI 机器没有在本机采过基线时，
  回归层（基线×容差）无意义（构建机基线铁律：跨机器比较无意义），
  只判挂死层（绝对秒数跨机器成立），其余行报
  `no baseline for this machine`；从属归因照常。CI 首采基线（P3-2）
  落地后换回全量判定。

### Hyperbot Worker 分段诊断（复用 hyperbot-ready 行）

打包 Hyperbot 启动时，Worker 在 stdout 输出既有 `[SD-PERF] stack` 家族的
分段行，用于定位 `hyperbot-ready`（`hyperbot-start → hyperbot-ready`）内部
慢在哪一段，不新增并行指标或预算行：

```text
[SD-PERF] stack hyperbot-worker-boot +0ms
[SD-PERF] stack hyperbot-worker-imports +3144ms
[SD-PERF] stack hyperbot-worker-runtime-init +3145ms
[SD-PERF] stack hyperbot-worker-listen +3146ms
Hyperbot worker listening at http://127.0.0.1:<port>
```

`boot` 标记 Python 解释器已进入 Worker（启动前耗时看父进程 `hyperbot-spawn`
与该行时间戳之差），`imports` 覆盖依赖导入，`runtime-init`/`listen` 覆盖
运行时构造与监听。就绪协议不变；桌面/Launcher 超时与提前退出错误会附带
最后到达的阶段。`HYPERBOT_WORKER_IMPORTTIME=1` 仅在排查时重执行解释器加
`-X importtime`（stderr 输出导入明细）；`HYPERBOT_WORKER_PYC_REPORT=1` 在
`imports` 行追加依赖模块的 `.pyc` 命中/未命中统计（有额外开销，默认关闭；
打包校验脚本会开启并断言无未命中）。

打包路径会预编译 Worker 启动依赖并门禁 `.pyc` 覆盖率（`workerPycVerdict`）：
Linux 单文件/Docker 在共享 bundle 阶段用目标 Python 预编译并剔除
`PYTHONPYCACHEPREFIX`；Windows 桌面与 Linux/容器打包均跳过不参与启动的
`anthropic`/`transformers` 以控制包体与解包成本，`openai` 必须编译。

### 首对话端到端与各段之和的对账

首对话的 8 个 api 段（run-enqueue / run-schedule / agent-build /
skills-list / skills-import / model-dispatch / first-byte /
recording-done）**不是**端到端窗口的划分，直接相加是错的：

- `agent-build` 是最外层包裹，`skills-list` 与 `skills-import` 在它的
  try 块内；
- `first-byte` 与 `model-dispatch` 共用同一个 `streamStarted` 起点
  （`first-byte ⊇ model-dispatch`）；
- `recording-done` 落在 `first-byte` 之后的尾段里。

所以"八段相加 = 端到端"在任何实现下都不成立，差额不是测量误差而是
重复计数与未打点间隙的混合。`parse-perf-timeline.mjs` 的
`firstChatAccounting()` 用**互不重叠的划分表**替代求和：

| 划分项 | 类型 | 含义 |
| --- | --- | --- |
| `run-enqueue` | 段 | 入队（引用解析 + 设置冻结 + run 行） |
| `idle:enqueue->schedule` | 间隙 | 调度器拾取排队 run 前的等待 |
| `run-schedule` | 段 | 从拾取到进入 executeAgentRun |
| `idle:schedule->build` | 间隙 | executeAgentRun 入口到 execute() |
| `agent-build` | 段 | 上下文/插件/工具表/技能/桥/网关构建 |
| `idle:build->first-byte` | 间隙 | 构建完成到首个上游 delta（Hyperbot 网关会话上由 `hyperbot-submit` + `hyperbot-dispatch` 两段嵌套铺满，见下） |
| `first-byte` | 段 | TTFT 代理（首字节） |
| `tail:first-byte->run-end` | 段 | 首字节之后：剩余轮次 + 收尾 + 终态 |

这 8 项两两不重叠、合起来恰好覆盖 `run-enqueue enter → run 终态`，
所以 `sumMs === windowMs`，`residualMs === 0`——这是"对得上"的
**可检验形式**，由单测钉死（residual 非 0 即红）。嵌套的段
（skills-list / skills-import / model-dispatch / recording-done；Hyperbot
网关会话再加 hyperbot-submit / hyperbot-dispatch）单列为 `nested`，只展示
不参与求和——它们正是"不能相加"的原因。Hyperbot 那两段与行表判的是
同一对事件：2026-12-19 真机 13ms + 2710ms = 2723ms，恰好铺满整个
`idle:build->first-byte`，所以这个间隙在 Hyperbot 上不是空闲，而是提交
往返加上等待首个模型请求到达网关。没有 Hyperbot 证据的会话不列这两段。

窗口终点是一次性标记 `first-chat-run-end`（`sdPerfApiMark`），不是
事件对的一半：run 行由 run 生命周期写一次、自己没有再发 enter，所以
它只能配窗口起点 `run-enqueue enter`。run 未达终态时该标记不存在，
窗口判 hang（带缺失事件名），绝不拿残缺和当总数。

### 两层预算的数值出处

`perf-budget.json` 的 hangMs（H1-H9）与 baselineMs（R1-R12）出自
设计文档 §4a/§4b。shell 域的基线采自 2026-11-24 签名 v0.4.0 包的真机三会话
日志（首启 18.8s / 热启 8.5s & 8.2s 到 AGENT-READY），热启基线是
两会话均值；首对话 api 域的基线是设计值（打点晚于那份日志）。n=1~2 的项待
P3-2 发布跑补到 n≥5 冻结——`first` 表的 `skills-import`（1341ms，冷启动 DMG
实测，n=1）与 `agent-build`（2000ms，为包住两段往返而设的设计线）就是这样的
**暂定值**，出处见文件头；在那之前 CI 一直跑 `--hang-only`，不判回归线。

`first-chat-e2e`（端到端窗口）另有一条预算行，同样是**设计值**：尚无
真机端到端样本。它不取八段之和——八段嵌套不可加，而且任何一段重定
预算都会让和自动漂移，与窗口脱节。

`later-chat-e2e` / `later-chat-app`（⑤b 后续对话，2026-12-16 加）是同一
会话里**第 2 条答完的消息起**的两个衍生行：前者是它自己的窗口，后者是窗口
减去窗口内模型段（软件自身耗时，报告标「已去除模型」）。多次后续对话取软件
自身耗时**最大**的那条。取消/失败的 run 到达终态标记也不算后续对话；没发第
2 条时两行报「不适用」。三张表都只有 hangMs、无 baselineMs：真机实测后续
对话 app 2638ms / 2355ms（n=2，未到 n≥5 冻结线）。

## 预算维护（改 perf-budget.json 前必读）

1. **hangMs 改动 = 走 PR + 带实测依据**。阈值不可放松到测不出
   事故（pyc-budget 先例：单测里钉着 W25 事故实数）。
2. **回归基线只在发布跑刷新**；PR 跑只读比对（防青蛙温水：
   每次刷新都比上次慢一点）。刷新时更新 `updated` 字段并记 n。
3. **加新组件**：在 `parse-perf-timeline.mjs` 的 `PAIRS` 表加事件
   对（必须单域，或跨域但两行都带时间戳）→ 在 perf-budget.json
   两档都加预算行 → 跑单测（`COMPONENT_NAMES` 交叉校验会抓漏配
   对的死预算行）。
4. **防呆测试已钉**：hang 线必须严格高于回归线；容差被锁在
   1.2-2.0 区间；verdict 内存表与 json 必须一致（单一真源）。

## 真机实测三件套（首对话到底花在哪）

CI 用 mock 模型，测得的是**应用侧**耗时；真实用户装完机器，等他的是
应用侧 + 模型往返。两个数不是一回事，这一节的三件套就是拆它们用的。

```bash
# ① 拿真实模型跑一次首对话（需要 scripts/model.config：BASE_URL / KEY / MODEL）
bash scripts/perf-real-first-chat.sh
#   输出 release/perf-real/<时间戳>/，含 shell.log / api.log / judge-shell.log /
#   gate.log / model-summary.txt / first-chat-sse.log
#
#   model.config 是入库文件，三项密钥留空。填了就进 diff —— 真 key 请写
#   同目录的 model.config.local（已 git-ignore，存在时优先于 model.config），
#   或 --env <你的私密文件>。三项任一为空脚本会直接报缺哪一项，不会跑起来。

# ② 拆首对话窗口，逐段列出，残差必须为 0
node scripts/first-chat-timeline.mjs <judge-shell.log 或 shell.log>
#   marker 口径：日志里有 event=sd-perf（api.log 真的写出来了）
#   http  口径：没有 sd-perf 时退回访问日志 + model-sse-summary
#   --mode auto（默认）自动选并声明用了哪个；--json 给机器读
#   退出码 0=账对得上 / 1=账对不上或时钟倒挂 / 2=用法错或压根没对话

# ③ 两台机器的账本对比（只比恒等式，不比绝对毫秒）
node scripts/reconcile-report.mjs <参考日志> <用户日志>
#   绝对毫秒差异是机器差异，不是缺陷；residual 0 是否双方都成立才是判定

# ④ 人自己装完跑过之后：直接读他自己的日志，出报告
node scripts/real-install-report.mjs
#   自动探测 ~/Library/Application Support/{ScienceDiscovery,sd-shell}/logs/api.log
#   与 ~/Library/Logs/{ScienceDiscovery,sd-shell}/shell.log（两个名字都探，取在长的）
#   输出 release/real-install/<时间戳>/real_report.html + real.json
#   --json 给机器读 / --no-html 只要终端 / --budget real|first|warm
#   --history-root <dir> 指定历史树（默认 release/，读写都去这里）
#   退出码 0=全部在判定线内 / 1=有项越线 / 2=找不到日志
```

**报告形态与自动化报告同构**：`历史趋势曲线` + `七指标卡片` 两段，各七张卡（第⑦项「提示词数量」仅 hyperbot 后端有采样，一期仅观测、无数值线）。
趋势卡里画**两条线**——灰的是自动化历史（读 `release/perf-local/*/` 的四个
JSON），蓝的是本机实测（读 `release/real-install/*/real.json`）；横轴是**时间**，
不是 run 序号。两条链长度不同、没有共同序号，按序号画会把唯一一个实测点放到
最老那个自动化点旁边，凭空造出一段两天的环比。

**实测历史靠自己累积**：每跑一次就把七个值写进 `release/real-install/<时间戳>/real.json`，
下一次跑读回来。所以第一次只有点，第二次才连成线。

**测不出来的就记缺失，不拿别人的数顶上**：

- ② 安装时长：真机安装是一次 Finder 拖拽，那一刻产品还没运行，没人给它计时。
  自动化那行 `install-dit 28000ms` 是 `ditto` 拷进临时目录，不是同一件事，印在
  实测列就是个谎。
- ⑥ 卸载残留：macOS 上没有安装器式卸载（拖进废纸篓就是卸载），也没有注册表和
  共享目录可扫。这里写「无需看护」，不是「0 残留，通过」——后者是在报一次没
  发生过的测试。

**①②③ 都是造一个世界再测，④ 是读已经发生的世界**：前三个脚本挂 DMG 到临时目录、
铺全新 dataDir、用 curl 驱动对话——它们回答“这个 build 行不行”，回答得很好。
但它们结构上答不了另一个问题：**用户那台机器上到底发生了什么**。真实安装有持久
dataDir（重启后短路跳过解包）、有首次解包 1.0G、有人在 UI 里挑模型，这些在临时世界里
都不存在。而把临时世界的数字当成真实世界的，正是两条预算线一开始就标错的原因。`real-install-report.mjs` 不注入任何探针，只读产品自己写的两份日志。

**为什么需要独立的 `real` 预算表**：`first`/`warm` 两档是 CI 用 mock（往返 3ms）
标定的，其中两条对真实模型结构性失效——

- `skills-import`：二次启动实测 1382ms → 2ms。它是一次性暂存成本，持久化 dataDir
  上只发生一次。设计值 800ms（线 1120ms）下每跑一次真机就报一次 REG，久了会盖住
  真回归；#1770 finding 2 之后 `first` 改用冷启动 DMG 实测 1341ms（n=1，
  线 1877ms），1382ms 已在线内，`real` 档的 1400ms（线 1960ms）只比它高 83ms。
  `warm` 仍是设计值 800ms——1341ms 是冷启动成本，而热会话跑在持久 dataDir 上，
  导入是幂等的（约 2ms）；把冷值放进热表，重新暂存这种回归会正好落在基线上被判 ok。
- `first-byte` 3000ms：这一段**包含模型首字延迟**。实测 3077ms 里 3017ms 是
  模型 TTFT，应用侧约 60ms。mock 基线对真实 provider 不成立。

所以 `perf-budget.json` 多了一档 `real`，只放两种场景下含义相同的组件
（`skills-import` 取**冷启动**值 1400ms、`first-byte` 取 3500ms、`recording-done`、
`first-chat-e2e` 取实测 7000ms），启动链仍走 `first`/`warm`。`first`/`warm`
的 hang 线一个都没动；#1770 finding 2 只动了 `first` 表的回归基线：`skills-import`
改用冷启动 DMG 实测 1341ms，`agent-build` 相应提到 2000ms 以包住两段往返，
`skills-list` 保留设计值 500ms，`warm` 表一个数都没动——CI 仍跑 `--hang-only`，
语义不变，48 项预算测试仍全绿。


**两种口径为什么必须都支持**：`event=sd-perf` 由 api 的可操作日志写出，
只有 API 端配置了日志器才有（CI 冒烟有）。打包版直接跑时 api.log 可能
是空的，此时 marker 口径无米下锅——但这次运行并非不可测，访问日志
（stack 的 stdout）永远在。只认 marker 口径，会把一次真实的 8 秒首对话
读成“测不了”，或者退化成只报应用侧的那 3.4 秒。

**模型占比是第三条轴**：marker 口径下它藏在 `first-byte` 段里，http 口径
下它就是 dispatch→首字节。两种口径都把它**和窗口并排报**，绝不折进窗口
——读者要的那句话是“8 秒里有 4.6 秒在等模型”，不是“应用侧 3.4 秒”。

**dataDir 必须用 realpath**：macOS 上 `/var` 是 `/private/var` 的软链，
`mktemp` 给的是前者、app 内部用后者。播种 `/var/...` 会让 venv 的相对
软链解析成一跳之差，start-stack 直接失败；就算没失败，api 日志器写的是
它自己那份 dataDir，播种错了就一条 `[api]` 行都收不到——一次看着健康的
运行，sd-perf 标记全丢。`perf-real-first-chat.sh` 在播种前做 realpath。

## 已知边界（诚实清单）

- warmup 段只覆盖 `AGENT-READY → [warmup] 200`；模型 API 往返不
  归 CI 看（首答全口径归真机实测，见设计 §1 分层）。
- `adapter-spawn` 无 healthy 配对（缺口①，P2-1 补打点）。
- warmup 只记 status 无 elapsed（缺口②，P2-2 补）——本门禁用墙钟
  近似，两处打点补齐后换精确值。
- 基线 n=1~2，单机单环境；跨机器比较无意义（构建机基线铁律）。
- 时间戳继承误差：无时间戳裸行继承上一行时间戳，实测误差为
  管道 flush 间隔（亚秒级），远低于秒级预算线。

## 接线状态

- **已就绪**（本 PR）：机制件 + CLI + 单测，纯函数零行为变化。
- **本地一键**（本 PR）：`perf-local-metrics.sh` 把 CI 跑的门禁链原样搬到
  本地（对现成 DMG，无需先构建），产 `win安装包性能报告.html` 单文件离线报告
  （七指标卡片 + 证据日志）；真机全链验证过（本分支自出包，arm64 DMG，
  当时为六指标、六项全部实测——⑦ 提示词数量为后加，另见下）；且首跑即在
  残留检查中抓到真实孤儿进程（app 侧
  退出清理缺口，单独跟踪）。**macOS 侧已真机跑通全链；Windows 侧是结构
  镜像，尚未在真机或 CI 上执行过**：`perf-local-metrics.sh` /
  `perf-local-metrics-win.ps1` 同构，`perf-smoke-mac.sh` /
  `perf-smoke-win.ps1` 同构，win 侧另有 `ps1-static-guard.mjs` 静态守卫
  ——但静态守卫只证明脚本**结构**合规（无 `Get-Content -Raw` 裸匹配、无
  未定义变量等），不证明 win smoke 的判定逻辑在真实 Windows 环境正确。
  win smoke 从未在 CI 中跑过（`tier-policy.mjs` 的 `desktopProfiles` 不含
  `pr`/`merge`），也没有真机运行日志。在拿到一份 win 真机全链日志之前，
  不要把它当作已验证。
  `perf-report-html.mjs` 也可单独对任一 `SD_PERF_JSON_DIR` 输出目录使用。
- **已就绪**（本 PR 增补）：`--hang-only` 模式（CI 机器无本机基线时
  只判挂死层）+ `perf-smoke-mac.sh` 冒烟脚本（出包后真启动 App：
  **真实 home 三轨道**——wizard 状态备份/预种/恢复、日志字节偏移增量、
  单实例锁预检（Electron 在 macOS 忽略 `$HOME`，隔离 HOME 设计已被
  真机证伪，v2 起为三轨道设计）；等 AGENT-READY、温退出、交门禁判定；
  超时/中途崩溃不放弃——把日志交给门禁判成 hang 才是冒烟的意义）。
- **P3-1**（✅ 已接线并实证）：`build-mac.sh` step 6（`SD_PERF_SMOKE=1`
  开启）+ `ci.yml` macos-desktop env/artifact；fork Package@macos 首跑
  绿（ok 10/hang 0/exit 0）。两连击计数逻辑放 CI wrapper（P3-2 后）。
- **P3-3**（可选）：Windows 侧 `package-sd-windows.sh` 同构对接。
- **两连击的当前边界**（诚实清单）：trend 链只对**判定结果为
  `regression`** 的行计数。CI 冒烟跑在 `--hang-only` 下（runner 无本机
  基线，回归层无意义——构建机基线铁律），timing 指标只判挂死层，不产
  regression 行，**不参与两连击**；尺寸门禁（`perf-1-installer-size`，不走
  hang-only）的 regression 行才进链。runner 本机基线（P3-2）落地后，
  换回全量判定，timing 的 regression 行才会进链。PR/README 承诺的
  “同一回归两连击升 fail”在 timing 侧到时生效，当前只对 size 生效。

## Linux 单文件二进制（看板可 ingest 子集）

Linux **没有** Electron 桌面安装包：`application/electron-builder.yml` 只有
win (NSIS) + mac (DMG/zip)。产品线是 `scripts/package-binary-release.sh`
产出的单文件 `ScienceDiscovery-*-linux-{x86_64|aarch64}`（`./ScienceDiscovery serve`）。

因此七指标里 **③首次初始化 / ④热启动**（依赖 Electron shell timeline）在
Linux 上**客观上做不到**，禁止用假 sessions 凑看板；**⑤首对话 / ⑦提示词数量**
由 `perf-smoke-linux.sh` 驱动一次真实对话后交 `perf-api-gate.mjs` 落盘
（`perf-5-first-chat-linux.json` / `perf-7-prompt-size-linux.json`）。

已接线路径（`ci.yml` Binary release job，两个架构各跑一遍）：

```bash
node application/scripts/perf-linux-binary-metrics.mjs --binary <built-binary>
# SD_PERF_JSON_DIR → perf-1/2/6 + capability；artifact: perf-metrics-linux-{x64|arm64}-<sha>
bash application/scripts/perf-smoke-linux.sh "$BINARY" --hang-only
# → perf-5-first-chat-linux.json + perf-7-prompt-size-linux.json（同一个 artifact）
```

`perf-smoke-linux.sh` 这一步在 **daily / package / release** 三档都跑
（release 自 2026-12-25 起纳入，用户拍板：release 产物必须带与 win/mac
同口径的 ⑤⑦；release 档为 `continue-on-error` **只采数不拦发布**，
daily/package 仍按退出码判红 job）。

| 看板格 | Linux 现状 |
| --- | --- |
| ① 安装包大小 | 二进制文件 MB（component `installer`） |
| ② 安装时长 | `ScienceDiscovery extract --to` 墙钟（`install-extract`） |
| ③④ 启动态 | **未测**（无桌面壳；见 capability.json） |
| ⑤ 首对话 | `perf-smoke-linux.sh` → `perf-api-gate.mjs`，落 `perf-5-first-chat-linux.json`（api 域各段 + first-chat-e2e） |
| ⑥ 卸载残留 | extract 目录删除后的进程/足迹扫描（ports 在 extract-only 路径记 ok） |
| ⑦ 提示词数量 | 仅 hyperbot 后端：`perf-api-gate.mjs` 从 api 日志首个 `prompt-size` 打点落 `perf-7-prompt-size-linux.json`（一期仅观测，无数值线） |

三端七指标还差 ③④：需要给 electron-builder 加 linux 目标（Electron 桌面壳），
`perf-smoke-linux.sh` 与 ⑤⑦ 的接线已经就位。
