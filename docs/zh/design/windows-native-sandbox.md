# Windows 原生沙箱（AppContainer）——设计

状态：Issue #1690 草案。基线 `4594a4a36`。本文是 Windows 原生沙箱 v1 冻结的威胁模型与能力声明，如实写明 AppContainer 相对 Linux bubblewrap/seccomp、macOS Seatbelt 的弱项。

## 目标

在 Windows 10+（x64）上运行 `run_shell` / `run_python`，不依赖 WSL、不做内核驱动、安装不求提权，只用系统自带 API：AppContainer 配置文件、显式 ACL 授权、低完整性受限令牌、Job Object 与进程缓解策略，由小型原生助手 `sdbox.exe` 启动。

不做：比用户级更强的隔离、反恶意软件保证、向进程隐藏宿主路径、AppContainer 默认之外的界面隔离，以及低于支持下限的 Windows 版本。

## 威胁模型

防护对象（针对沙箱内被攻破或行为异常的 Agent 进程）：

| 资产 | 手段 |
| --- | --- |
| 授权根之外的文件（用户目录、其他盘、`%APPDATA%` / `%USERPROFILE%` 里的凭据） | AppContainer SID + 显式 DACL 授权：令牌在这些路径上没有 ACE，打开即拒绝访问。没有 `--ro`/`--rw` 授权就没有访问权。 |
| 系统目录与其他用户数据 | 低完整性令牌 + AppContainer 默认拒绝；只有授权根被写入 ACE。 |
| 默认网络出站 | 零 capability（不含 `internetClient`、`privateNetworkClientServer`、`internetClientServer`）→ Winsock 初始化/`connect` 失败。没有 proxy-only 回落：进程自身打不开套接字。 |
| 运行取消后的孤儿进程 | Job Object 配 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`；后代进程自动归入同一个 Job。 |
| 借提权/签名程序逃逸 | 进程缓解策略：禁远程镜像加载（`IMAGE_LOAD_NO_REMOTE_ALWAYS_ON`）。**未启用**「仅微软签名镜像」策略：沙箱内要运行用户安装的 micromamba `python.exe` 等非微软签名程序，启用会让执行直接失败。AppContainer 本身已挡住管理员级操作；受限令牌去掉 `BUILTIN\Administrators` 与强权限。 |

不防护（用户文档须如实写明）：

- 内核或虚拟机漏洞、硬件侧信道、rowhammer 类攻击。
- 依赖图形与窗口系统调用的攻击。「禁 win32k 系统调用」这项缓解策略**没有启用**：实测它会让自带初始化例程的扩展库在容器内启动失败（`0xC0000142`），Python 的 `_ssl`、`_hashlib`、`_ctypes` 均受影响，而程序演进需要加载它们。该策略在另外两项缓解措施（禁远程镜像加载、AppContainer 边界）之外本可再收窄一层攻击面，此处在攻击面与可用性之间选择了可用性。`native/sdbox/escape-check.mjs` 第 8 项固定了这一取舍。
- 利用 `ALL APPLICATION PACKAGES` 可读面（系统程序、显式 `--ro` 的共享目录、全局可读数据）的攻击——任何 Windows AppContainer 应用都有同等暴露面。
- 通过计时、CPU/磁盘占用或全局可读命名对象形成的隐蔽信道。
- 超出 Job 生命周期的后台进程；关闭 Job 即终止。
- 用户显式 `--rw` 授予的任何东西（workspace 按设计可写；授权根内的符号链接指向外部时，由系统 ACL 检查裁决，仍然拒绝）。

与另外两个平台的如实对照：

| 属性 | Linux bubblewrap + seccomp | macOS Seatbelt | Windows AppContainer（本设计） |
| --- | --- | --- | --- |
| 路径可见性 | 挂载命名空间重映射视图，被拒路径不存在 | 按路径规则拒绝 | 基于 ACL：被拒路径**仍然可见**（父目录可列举即可枚举），打开时拒绝 |
| 系统调用粒度 | seccomp-bpf 过滤 | Seatbelt 策略操作 | 无系统调用过滤，只有缓解策略（禁远程镜像加载） |
| 关闭网络 | 无网卡的命名空间 | 拒绝 network* 操作 | 零 capability；Winsock 初始化/连接失败 |
| 写入限制 | 只读绑定挂载 | file-write* 拒绝规则 | 只对 `--rw` 根授予 ACE |
| 逃逸面 | 内核命名空间缺陷 | Seatbelt 缺陷 | AppContainer 边界缺陷；弱于独立虚拟机 |
| 是否提权 | 用户命名空间（有时被禁用） | 不需要 | 不需要（**不走**回环豁免，它需要管理员） |

## 文件系统模型

`sdbox.exe` 接收显式授权，只改 AppContainer SID 的 DACL：

- `--rw DIR` — 对 `DIR`（含子树）给容器 SID 授予 FILE_ALL_ACCESS。用于 workspace 与运行临时目录。
- `--ro DIR` — 对 `DIR` 及后代授予 FILE_GENERIC_READ | FILE_GENERIC_EXECUTE。用于 micromamba 前缀与数据目录。
- `%SystemRoot%` 下系统目录经 `ALL APPLICATION PACKAGES` 保持可读；本设计不额外授权。

每条授权都以容器 SID 的显式 ACE 记录在被授权路径的 DACL 上：`sdbox.exe` 用 `SetEntriesInAclW(SET_ACCESS)` 只替换该 SID 自己的 ACE，不触碰其他 SID 的既有 ACE。授权步骤在**每次**执行时都会运行，每个 `--ro`/`--rw` 参数各跑一遍（`GetNamedSecurityInfoW` → `SetEntriesInAclW` → `SetNamedSecurityInfoW`）。**每次执行都使用自己的 AppContainer profile**（每次启动生成 `sciencediscovery-agent-<随机>` 名字），所以并发或后续启动不会共享 SID。子进程树退出后，`sdbox.exe` 会回收本次在授权根上添加的 ACE（Windows 会随显式 ACE 的移除一并传播清除子项上的继承 ACE），并删除它创建的 profile；一次启动不会留下残留访问。`--probe` 路径保留固定的 `sciencediscovery.sdbox.probe` profile 并在探针结束后删除。启动器仍绝不授权 `%USERPROFILE%`、`%APPDATA%`、盘符根或注册表。

## 网络三模式

| 模式 | 行为 | 说明 |
| --- | --- | --- |
| `none`（默认） | 零 capability；进程打不开 Winsock | 提供器可用时 runner 上报 `modes: ["none"]`、`enforced: true`、`enforcement: "appcontainer"` |
| `domain-allowlist` | 在容器自身网络上下文里起出口代理（broker），请求由 runner 既有网关仲裁 | 用容器内 broker，**不用**回环豁免（回环豁免需管理员权限，破「零提权」承诺）。拒绝路径诚实：broker 起不来则所有连接失败并在运行结果中报告 |
| `open` | 授予 `internetClient` capability | 仅当该次运行的网络设置要求时 |

## 启动器 `sdbox.exe`（命令行与 bwrap 同构）

```text
sdbox --profile <name> [--ro DIR]... [--rw DIR]... [--env K=V]... [--cwd DIR]
      [--no-network | --network open] [--timeout-ms N] [--probe] -- <命令> [参数...]
```

- 为本次启动唯一的 `--profile` 名创建 AppContainer 配置文件（派生 SID），把请求的根授权给该 SID，并在退出时撤销这些 ACE、删除它创建的配置文件；未传 `--profile` 的启动会自行生成唯一名字。`--probe` 路径使用自己的固定配置文件并在探针后删除。
- 构造带 AppContainer SID 的低完整性受限令牌；在 Job Object（kill-on-close）里以挂起状态创建进程；恢复前把进程加入 Job。
- 创建进程前设置缓解策略（`STARTUPINFOEX` + `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`，外加 Job 限制）。目前只启用「禁远程镜像加载」；**不启用**「禁 win32k 系统调用」，原因见「不防护」一节。
- `--probe` 输出机器可读能力行（`appcontainer=ok|fail;<原因>`）并以 0/1 退出；`sandbox-capability` 探针消费它。
- 透传子进程退出码；诊断只写 stderr。

## v1 记录的决策

| # | 决策 | 选择 | 理由 |
| --- | --- | --- | --- |
| D1 | 签名路径 | 发布产物用 Azure Trusted Signing；未签名开发构建只在显式环境变量覆盖下允许 | 维护者决策；仓库当前无签名配置 |
| D2 | 白名单传输 | AppContainer 内起出口 broker（不用回环豁免） | 不需提权；回环豁免需管理员（F18） |
| D3 | CI 通道 | 新增 `os: windows` tagged profile 与路径过滤 PR job；全量放 daily/release | PR profile 目前固定 linux（F19） |
| D4 | 设计文档 | 本文（en + zh）随实现 PR 落 `docs/*/design/` | 旧设计提交 `2c3ee942` 不可达（F23） |
| D5 | ACE 回收 | 每次执行使用唯一的 AppContainer profile/SID；`sdbox.exe` 在启动退出时回收本次添加的 ACE 并删除它创建的 profile；只有 `--probe` 保留固定 profile（同样删除） | 解决评审问题：授权不再在单次执行结束后残留，也不会泄漏给共享同一 SID 的并发或后续启动 |
| D6 | Windows 默认提供器 | `auto` 在 Windows 上解析为 `appcontainer`，与 macOS（Seatbelt）、Linux（Bubblewrap）一致——三个桌面平台的安装包都默认启用各自的原生沙箱（负责人决定 2026-11-26）。启动器不可用时的降级沿用 macOS 的既定做法：启动探测（`sdbox.exe --probe`，10 秒上限）失败不拦截、不弹窗，本次会话直跑，唯一展示处是「设置 › 连接 › 沙箱网络」的沙箱状态行；Runner 启动时还会再探测一次，失败则回退 `none` 并记入 `/health.sandbox.attempted`。安装包已携带 `sdbox.exe`，无需另配路径（源码运行时可用 `--sdbox <路径>` 或 `SCIENCE_AGENT_SDBOX_PATH` 指定）；显式的 `SCIENCE_AGENT_SANDBOX_PROVIDER=none` 仍然可选 | 交付行为要与 macOS/Linux 一致：Windows 安装包默认带沙箱。此前「`auto` 走直跑」的理由是探针失败的机器会静默回退、把交付行为说错——该顾虑由状态行消除（回退不再静默），且 Runner 侧的探测回退让缺失启动器不至于锁死用户。安装包由 `scripts/package-sd-windows.sh`（dist 阶段编译）与 `assemble-backend.mjs`（`--expect-sdbox` 门禁）携带 `sdbox.exe`。范围说明：程序演进在 Windows 上同样经 `sdbox.exe` 隔离（Python 边车的 `appcontainer` 后端），与 macOS 一致——启动器探测失败时才逐次确认后直跑，状态行如实说明。它的授权范围比 Agent 运行更窄：候选代码只在本次运行的临时目录里工作，因此只读解释器目录、可写该临时目录，不涉及用户的工作目录 |

## 验收标准

1. 沙箱内读 `%USERPROFILE%` 失败、写 workspace 成功（探针证据）。
2. 默认断网（零 capability，连接尝试失败）；白名单模式经仲裁在运行策略批准时可用；拒绝路径诚实。
3. 沙箱起不来或探针失败时，runner 明确回退今日直跑路径并 fail-closed——未沙箱运行时拒绝/锁定 `always_allow`（须先接线治理，才能称 fail-closed）。
4. 零回归：Linux/macOS 路径与 `bubblewrap | seatbelt` 枚举语义不变；POSIX 套件全绿。
5. 门禁：`pnpm ci:l1` 与相关 `pnpm test:shared` 切片通过；新 `windows-latest` lane 全绿（planned == executed == passed）。
6. 所有按 `SandboxKind` 分支处（executor、server 网络能力、桌面壳）对 `appcontainer` 有测试覆盖。
7. 设置页沙箱状态行与 Recheck 在 `apps/desktop`，并纳入 `source-test-map`。
8. 本文与最终实现一致。

## 交付批次

| 批次 | 内容 |
| --- | --- |
| B0 | 冻结威胁模型与本设计文档（en + zh）；记录上述四项决策 |
| B1 | `sdbox.exe`：AppContainer 配置文件/LSA、ACL 授权、受限令牌、Job Object、缓解策略、CLI、`--probe`、构建脚本、逃逸自测 |
| B2 | `sandbox-capability` 新增 `appcontainer` 提供器（探针、缓存、话术）+ 共享 schema 扩展 `SandboxKind` + 分支审计 |
| B3 | runner win32 路径：`executor.ts` 的 `appcontainer` 分支（拼 `sdbox.exe` 参数）、`server.ts` 提供器解析/readiness；接线 `ExecutionGovernance` 使未沙箱运行不能选 `always_allow` |
| B4 | 网络三模式：默认零 capability 断网；白名单 broker；拒绝路径诚实；能力上报 |
| B5 | 路由描述符/角标与桌面设置页状态行 + Recheck（改 UI 前先出预期效果预览） |
| B6 | 测试、`os:windows` profile + 路径过滤 PR job、真机 nightly 旅程、文档更新 |

## 测试设计

单元：CLI 参数构造、每次启动的唯一 profile 名、ACL 授权收敛（同一 SID 重复运行收敛到同一 ACE）、每次启动的清理（回收 ACE 并删除 profile）、提供器探针解析与缓存、schema 枚举校验、`SandboxKind` 分支选择、拒绝话术。
集成：Windows 上 `sdbox.exe --probe`；沙箱内读拒绝/写允许；两次授权不同根的启动彼此隔离，同名 profile 在启动退出后读不到先前授权的根；零 capability 断网失败；取消时 Job kill-on-close 连子进程一起结束；回退路径如实上报。
端到端：runner 在真实 Windows 宿主的真实 AppContainer 里执行 `run_shell`/`run_python`，探针证据符合契约。
