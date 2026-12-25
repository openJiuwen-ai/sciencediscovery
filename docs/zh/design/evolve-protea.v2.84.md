# CDR 记忆写入对齐 harness 触发条件

设计评审稿 v2.84　2026 年 12 月 25 日　SD 基线 `8b1ce15e9`

本稿承接 [v2.83](evolve-protea.v2.83.md)。v2.0 至 v2.83 保留原文。本次把 CDR 设计记忆的写入时机改成与 OpenDDE harness `DesignOrchestrator._case_triggers` 一致，避免默认 `reflection_interval=20` 的短跑在结束时没有留下可复用经验。

## 原生序列与结构通道

仍按 v2.83：`SCIENCE_AGENT_HISTORY_NATIVE=1` 时接入 100 主机上的 MMseqs2 与 Foldseek。远程主机就绪本身不打开检索。

## CDR 轮间反思与跨轮经验

CDR 引擎保持既有 `reflection_interval`。到达间隔就反思，失败不中止运行。

每个已提交周期按 harness 规则收集触发条件：反思周期、全局最优提升、技能切换、停滞全量重设计、门控结果 mixed。任一触发成立就写入按靶序列分区的设计记忆。有反思文本时写入反思；否则写入该周期的可复用摘要。

设计前提取记忆的查询与 harness 一致：`antibody CDR optimization {objective} hotspot contact gate mutation lessons`。同一运行的后续设计提示，以及同一靶点的下一次运行，都会读到 `LONG-TERM DESIGN MEMORY`。记忆只作参考，读失败不阻断搜索。未配置数据目录的单元测试不落盘。Evolve 进程启动时带有 `SCIENCE_AGENT_DATA_DIR`，正式 CDR 引擎会落盘。

## 验收

1. 注入假 runner 的原生适配器能把 MMseqs / Foldseek 命中核验为案例。
2. 合成 HTTP 与远程主机就绪回归仍保持通道关闭。
3. CDR 测试在 `reflection_interval=1` 时，第二轮提示含上一轮反思；第二次运行的首轮提示含前一次记录的经验。
4. 默认反思间隔下，只要出现全局最优提升，第一次运行仍写入记忆，第二次运行能读到。
5. 在 100 主机上对合成 FASTA 跑通一次真实 `mmseqs easy-search`。
6. 在 100 主机上对真实 PDB 跑通一次真实 `foldseek easy-search`，命中分数取 `alntmscore`。
