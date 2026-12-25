# 原生双通道与 CDR 跨轮记忆

设计评审稿 v2.83　2026 年 12 月 25 日　SD 基线 `8b1ce15e9`

本稿承接 [v2.82](evolve-protea.v2.82.md)。v2.0 至 v2.82 保留原文。本次按当前讨论接入 100 主机上已有的 MMseqs2 与 Foldseek，并让 CDR 进化在轮间反思后把经验留给后续轮次和下一次运行。T01–T16 与 T15 的历史结论保持不变。

## 原生序列与结构通道

`SCIENCE_AGENT_HISTORY_NATIVE=1` 时，正式启动构造原生适配器。序列通道调用 MMseqs2 `easy-search`，结构通道调用 Foldseek `easy-search`，命令与 Protea 在 OpenDDE harness 主机上的用法一致。程序可在本机解析，也可通过 `SCIENCE_AGENT_HISTORY_SSH_HOST` 使用 `10.1.3.100` 上 `/root/.cache/protea/bin` 的已装程序。

查询对象仍是已授权产物版本。适配器按当前作用域映射表取出候选，命中必须回到映射中的 `externalId`，再走既有核验。单路失败只让该路降级。未设置开关时，正式启动仍不注入适配器；远程主机就绪本身不打开检索。合成夹具继续显式注入测试适配器，`nativeVerified` 保持 false。

两路原生适配器都接入后，状态与查询返回 `nativeVerified: true`。

## CDR 轮间反思与跨轮经验

CDR 引擎保持既有 `reflection_interval`：到达间隔就反思，失败不中止运行。反思文本写入按靶序列分区的设计记忆。同一运行的后续设计提示，以及同一靶点的下一次运行，都会读到 `LONG-TERM DESIGN MEMORY`。记忆只作参考，读失败不阻断搜索。未配置数据目录的单元测试不落盘。

## 验收

1. 注入假 runner 的原生适配器能把 MMseqs 命中核验为案例。
2. 合成 HTTP 与远程主机就绪回归仍保持通道关闭。
3. CDR 测试在 `reflection_interval=1` 时，第二轮提示含上一轮反思；第二次运行的首轮提示含前一次记录的经验。
4. 在 100 主机上对合成 FASTA 跑通一次真实 `mmseqs easy-search`。
5. 在 100 主机上对真实 PDB 跑通一次真实 `foldseek easy-search`，命中分数取 `alntmscore`。
