# Windows 沙箱支持：WSL2 插件（Provider B）交付设计

Status: 设计文档，提案中。需求：#1690。本文记录 Windows 桌面端通过可选的 WSL2 沙箱插件获得与 Linux 同级 bubblewrap + seccomp 隔离的交付设计，承接 #400 的既有规划与 #643 留下的路由层 stub。不改动 `bubblewrap | seatbelt` 沙箱枚举、Linux/macOS 路径，以及"无需 WSL"的产品承诺。

## 目标与交付边界

落地 Windows 执行路由三 Provider 中的 Provider B：从精简 Debian rootfs 导入的 WSL2 实例，在实例内运行带完整 bubblewrap/seccomp 沙箱的 Linux runner，并通过既有 self-deployed runner 通道注册。无法安装或不愿安装的用户保留 Provider A（直跑 + fail-closed 收紧），行为不变。

范围外：Provider C（远端）、原生 AppContainer 沙箱（可作为后续独立 issue 服务无法装 WSL 的机器）、POSIX 行为任何改动、以及本设计点名之外的插件中心改动。

## 现状与缺口

`SCIENCE_AGENT_SANDBOX_PROVIDER=auto` 在 win32 解析为 `"none"`，`run_shell` 经 starter 环境的 m2-bash 直接在宿主执行，靠 workspace 白名单、默认 deny-all 网络、ask-on-dangerous 审批锁与 execution-router 降级钩子补偿。`packages/execution-router` 已建模 `windows-direct | wsl | remote`，其中 `wsl` 槽位 stub（`available: false`），`detectWslState` 三态探测（ready / inbox-enableable / needs-download）已实现并有单测。缺失的是：rootfs 构建链、实例生命周期（import / terminate / unregister）、实例内 runner 引导与注册、路由槽位点亮、桌面安装/回滚体验。

## 路线决策

WSL2 是真实 Linux 内核，Linux 沙箱全套原样复用，威胁模型零重写。否决项：AppContainer + Job Objects（弱于 bubblewrap，需独立威胁模型，Chrome 级工程量）；Windows Sandbox / Hyper-V（Pro/Enterprise 版本限制，每次执行 VM 启动破坏首用预算）；Docker Desktop（重第三方依赖）。JiuwenSwarm 的 jiuwenbox 证明了可插拔运行时适配器模式（`bwrap`/`conch`/`lite` 共享一个契约），与 `ExecutionProvider` 同构；它没有 Windows 代码，只提供架构参考。

## 架构

```text
Windows 宿主（Electron 桌面端）
 ├─ API (:4410) ←— 既有 self-deployed runner 注册（token + endpoint）
 ├─ Runner-direct (:4311, sandbox=none)          Provider A —— 现状保留
 ├─ 【新增】WSL 插件管理器（application 层）
 │    ├─ wsl.exe 桥：UTF-16LE 输出、退出码语义、超时
 │    ├─ 六步安装状态机 + 断点续装 journal
 │    └─ rootfs 卷：~200 MB Debian，版本 pin、SHA256、签名
 └─ 【新增】WSL 实例 "sciencediscovery-sandbox"（wsl --import）
      └─ Linux runner（bubblewrap + seccomp，ext4 workspace）
           ↕ 127.0.0.1，WSL2 默认 localhost 转发
      以 self-deployed runner 身份注册 → Provider B: sandboxed=true
```

| 决策点 | 选择 | 理由 |
| --- | --- | --- |
| rootfs 基底 | 精简 Debian（~200 MB：bash、bubblewrap、python3、ca-certificates、核心库），可复现构建，GitHub Releases 插件卷分发 | 简化 #400 要求的再分发合规审查；审查若倾向 Ubuntu，构建脚本一行切换 |
| workspace | 实例内 ext4 | 9p `/mnt/c` 边界有 ~10 倍 I/O 损耗且破坏隔离假设；artifact 经既有 workspace 发布协议到达宿主 |
| runner 接入 | 复用 self-deployed runner 通道（`services/api/src/remote-runner.ts`） | 零新 wire 协议；回答 #643 开放问题——插件中心负责注册，路由层 stub 槽位原样点亮 |
| 网络策略 | 实例内 egress gateway，Linux 语义（默认 `none`，`domain-allowlist` 走 consent） | 沙箱网络 consent 流程原样生效 |
| 生命周期 | 安装导入实例；应用退出 terminate（状态保盘）；卸载注销并清 rootfs | #400 的"无死胡同"：一键回滚、无残留 |
| 内存 | `.wslconfig` 限额（默认 4 GB / 4 vCPU，向导可调） | `vmmem` 不得吞掉宿主 |

## 交付批次

每个批次独立可交付。估算按一名熟悉本仓的工程师，含单测与文档。

| 批次 | 内容 | 估算 |
| --- | --- | --- |
| B1 | wsl.exe 进程桥（UTF-16LE、退出码、超时）、实例生命周期（import / list / terminate / unregister）、安装状态机 + 续装 journal | 10 d |
| B2 | 可复现 rootfs 构建链（版本 pin、SHA256、签名）、CI 任务、SBOM + license 汇总 | 8 d |
| B3 | Runner-in-WSL：实例内自启、token 引导、self-deployed 注册、健康探测、版本对齐/升级 | 8 d |
| B4 | 路由对接：点亮 stub 槽位、探测聚合、装后热重探、降级钩子端到端 | 5 d |
| B5 | 桌面体验：六步向导真实进度、设置页沙箱卡片（按 #1639）、失败引导、回滚、`.wslconfig` 控制 | 8 d |
| B6 | 测试矩阵（Win10 2004/22H2、Win11 22H2+）、L4 nightly WSL lane、部署指南文档 | 6 d |

合计：45 人天；含 20% 风险缓冲约 54 人天（单人约 2.5 个月）。

## 实施清单

- [ ] B1 wsl 桥与实例生命周期，模拟中断测试证明 journal 续装。
- [ ] B2 rootfs 构建可复现（SHA256 pin）；`wsl --import` 后实例内 bwrap 探针通过。
- [ ] B3 实例内 runner 经 API runner 列表注册并 ready；`run_shell` 全链路沙箱内完成。
- [ ] B4 角标随实例状态切换 sandboxed/direct；实例丢失时降级钩子端到端触发。
- [ ] B5 安装/回滚全程无需终端；失败给出具体原因。
- [ ] B6 nightly WSL lane 绿（planned == executed == passed）；文档覆盖安装/回滚/排查。

## 测试设计

- 单元：UTF-16LE 解析、dism 三态输出（中/英）、退出码语义、journal 续装；路由槽位点亮与降级钩子（扩展 `packages/execution-router` 既有测试）。
- 集成（密闭）：实例内 runner 对回环 API 注册；模拟实例丢失后的能力刷新；ext4 到宿主视图的 workspace 发布。
- 真机旅程（nightly L4）：全新 Win11 VM → 安装 → `run_shell` 在 bubblewrap 内执行（以 `/workspace` 视图与探针命令断言）→ 网络默认 `none` 成立 → consent 卡走 `domain-allowlist` → 卸载无残留。
- 回归：POSIX 套件不变且全绿；未装插件的机器行为与今日完全一致。

## 验收标准

完整清单见需求 #1690。要点：干净 Windows 11 装插件后 `run_shell` 沙箱内执行且 `/workspace` 行为与 Linux 一致；实例丢失时服务端强制收紧 `always_allow` 会话并给出修复引导；卸载无残留；无插件与 POSIX 路径零回归；`pnpm ci:l1` 与相关 `pnpm test:shared` 切片通过。

## 风险

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| wsl.exe 输出编码随版本/区域变化 | 中 | 以退出码为准而非 stdout 解析；编码在 B1 桥内处理并有单测 |
| 企业策略禁用虚拟化/WSL | 中 | 探针诚实报告；Provider A 照常（现状） |
| rootfs 再分发合规 | 中 | B2 以审查为门禁；选 Debian 简化；构建产出 SBOM + license 汇总 |
| 实例内 runner 版本漂移 | 中 | 版本对齐检查标记 upgrade-pending，不静默运行 |
