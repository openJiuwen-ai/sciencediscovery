# 原生通道验证证据与进程稳定性

设计评审稿 v2.85　2026 年 12 月 25 日　SD 基线 `8b1ce15e9`

本稿承接 [v2.84](evolve-protea.v2.84.md)。v2.0 至 v2.84 保留原文。本次按评审把原生检索的验证状态改成实际执行证据，并避免远程检索子进程提前退出时拖垮 API 主进程。

## 原生序列与结构通道

仍按 v2.83：`SCIENCE_AGENT_HISTORY_NATIVE=1` 时接入 100 主机上的 MMseqs2 与 Foldseek。远程主机就绪本身不打开检索。合成夹具继续显式注入测试适配器，`nativeVerified` 保持 false。

适配器带上 `native: true` 只表示通道已注册。`nativeVerified` 要等两路都拿到执行证据：正式启动后探测 `mmseqs version` 与 `foldseek version` 成功，或该路原生检索实际跑通。状态接口、查询结果和继续回执都读这份证据。回执来源在原生适配器参与时记为 `native-adapter`，合成适配器仍为 `synthetic-adapter`。

远程检索向子进程写入查询对象时，必须接住标准输入流错误。子进程提前退出只让该路降级，不能让 API 主进程退出。

桌面历史面板和继续面板按服务端返回的 `nativeVerified` 显示已验证或尚未验证，不再固定写尚未验证。

## CDR 轮间反思与跨轮经验

仍按 v2.84。

## 验收

1. 注入假 runner 的原生适配器能把 MMseqs / Foldseek 命中核验为案例。
2. 合成 HTTP 与远程主机就绪回归仍保持通道关闭，`nativeVerified` 为 false。
3. 仅注册原生适配器、尚未探测或检索成功时，`nativeVerified` 为 false。
4. 子进程提前退出并关闭标准输入时，调用方收到失败，主进程保持存活。
5. 服务端 `nativeVerified: true` 时，历史面板和继续预览显示已验证文案。
6. CDR 测试在 `reflection_interval=1` 时，第二轮提示含上一轮反思；第二次运行的首轮提示含前一次记录的经验。
7. 在 100 主机上对合成 FASTA 跑通一次真实 `mmseqs easy-search`。
8. 在 100 主机上对真实 PDB 跑通一次真实 `foldseek easy-search`，命中分数取 `alntmscore`。
