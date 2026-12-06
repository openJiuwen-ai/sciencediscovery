# ScienceDiscovery ST 补全与代码加固设计

## 交付范围与计数

远程分支相对上游基线 `82dbd76a` 的累计交付口径为 **3,708 条新增 ST**。范围涵盖 Desktop、Electron 应用壳、后端服务、公共包及 JiuwenSwarm，排除基线原有用例和 `apps/web`。同一用例的跨平台运行与复跑按一次交付统计。 [远程分支](https://github.com/zhaochen39/sciencediscovery/tree/st/round2-st-implementation)

| 交付来源 | 条数 | 核对依据 |
| --- | ---: | --- |
| 历史五套入口 | 1,889 | Client Electron 428、API/Reviewer 280、Agent Runner 512、Research/MCP 499、Data/CI 170。按原始清单 ID 登记，部分 ID 共用执行脚本和断言 |
| 历史交付中其余用例 | 297 | 由历史交付数 2,186 减去 1,889 得出，现存历史记录缺少完整的一对一映射 |
| 扩展 ST | 1,514 | 用例执行台账，按测试文件与用例名称去重，均有通过记录 |
| 已合入上游行为的补充回归 | 8 | Control 3 条、Desktop 5 条，均可定位至当前测试源码 |
| **合计** | **3,708** | 可逐项定位 **3,411** 条，另 **297** 条保留历史交付数 |

历史入口可按 [ST 登记清单](../../test/st-case-registry/st-inventory.json)、[分支分配表](../../test/st-case-registry/st-branch-map.json) 和 [历史执行入口](../../test/st-legacy.md) 核对。扩展执行台账为本地 `reports/st-expansion/case-evidence.jsonl`，包含用例名、源码锚点、执行边界、断言和日志索引。上游回归见 [Control ST](../../services/api/src/runner-ports-timeout-research-copy.st.test.ts) 和 [Desktop ST](../../apps/desktop/e2e/system-about-reading-and-chat.spec.ts)。

## 设计与分布

### 3,708 条新增 ST 的分布

三个切面都使用同一交付分母，每个可定位条目在每张表只归入一行。模块取登记中的首个源码锚点。测试范围按主要验收边界归类，维度按场景标题中可识别的主要验证目标归类。历史清单的范围和维度描述登记目标，共用驱动的实际执行证据仍以驱动断言为准。扩展 ST 结合台账中的目标函数、测试入口与执行边界归类。297 条历史差额在三张表都单列。

#### 按模块

| 首个源码锚点 | 历史清单 ID | 扩展台账 | 上游回归 | 历史待对账 | 合计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `apps/desktop` | 1,008 | 158 | 5 | 0 | 1,171 |
| `services` | 655 | 868 | 3 | 0 | 1,526 |
| `application` | 170 | 133 | 0 | 0 | 303 |
| `packages` | 0 | 306 | 0 | 0 | 306 |
| `jiuwen_swarm` | 0 | 41 | 0 | 0 | 41 |
| `scripts` | 0 | 8 | 0 | 0 | 8 |
| `test/api` | 56 | 0 | 0 | 0 | 56 |
| 历史条目待逐项对账 | 0 | 0 | 0 | 297 | 297 |
| **合计** | **1,889** | **1,514** | **8** | **297** | **3,708** |

`apps/desktop` 覆盖设置、会话、搜索、Idea Tree、科研附件及产物预览。`application` 覆盖窗口与托盘、启动和重试、深链及本地状态。`services` 涵盖 Control、Runner、Launcher、Adapter、Evolve、Gateway、Paper 和 MemoryGraph。`packages` 涵盖研究包、CAS、模型协议、工作区与反馈等能力。跨进程旅程中登记锚点为测试入口的用例归入 `test/api`。

#### 按测试范围

| 主测试范围 | 历史清单 ID | 扩展台账 | 上游回归 | 历史待对账 | 合计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Frontend | 1,178 | 136 | 1 | 0 | 1,315 |
| Agent / Tool | 40 | 657 | 0 | 0 | 697 |
| Full Stack | 0 | 100 | 4 | 0 | 104 |
| API | 38 | 64 | 2 | 0 | 104 |
| Sandbox / Runner | 306 | 131 | 0 | 0 | 437 |
| Data / Artifact | 71 | 109 | 1 | 0 | 181 |
| Workflow | 112 | 147 | 0 | 0 | 259 |
| Backend Service | 144 | 170 | 0 | 0 | 314 |
| 历史条目待逐项对账 | 0 | 0 | 0 | 297 | 297 |
| **合计** | **1,889** | **1,514** | **8** | **297** | **3,708** |

Full Stack 归入有 Desktop 操作、实际 Control 调用和持久化证据的场景。Agent / Tool 含 Agent 执行、工具协议、权限与上下文。Sandbox / Runner 涵盖实际执行、资源环境和隔离边界。Data / Artifact 着重持久状态、版本、溯源及文件字节。Workflow 涵盖多步骤科研、Evolve、Idea Tree 和评审流程。API 和 Backend Service 分别记录接口验收和服务内外的独立运行契约。

#### 按 11 个测试维度

| 主测试维度 | 历史清单 ID | 扩展台账 | 上游回归 | 历史待对账 | 合计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 正常业务路径 | 709 | 593 | 0 | 0 | 1,302 |
| 异常路径 | 619 | 187 | 1 | 0 | 807 |
| 状态迁移与生命周期 | 69 | 63 | 1 | 0 | 133 |
| 模块间交互与集成 | 4 | 21 | 1 | 0 | 26 |
| 异常注入与故障恢复 | 193 | 207 | 1 | 0 | 401 |
| 幂等性与重复性 | 43 | 37 | 0 | 0 | 80 |
| 并发与竞争条件 | 41 | 49 | 0 | 0 | 90 |
| 权限安全 | 87 | 50 | 1 | 0 | 138 |
| 数据一致性与持久化 | 75 | 143 | 3 | 0 | 221 |
| 兼容性与环境差异 | 8 | 75 | 0 | 0 | 83 |
| 可观察性与结果可验证性 | 41 | 89 | 0 | 0 | 130 |
| 历史条目待逐项对账 | 0 | 0 | 0 | 297 | 297 |
| **合计** | **1,889** | **1,514** | **8** | **297** | **3,708** |

多个维度同时出现时，主维度优先取故障恢复、并发、幂等、权限、兼容、可观察性、数据、生命周期、异常或集成中的首个明确目标。普通业务路径收录其余场景。表中数值是按登记标题所做的单主维度归类，用于阅读交付分布。跨维度覆盖需查看对应断言。源码理论估算 **4,943** 条属于独立的覆盖规模估算。

## 验证与验收

新增 ST 按实际入口执行。涉及 Agent 的跨层验收使用真实 JiuwenSwarm 与 Adapter，并由本地模型夹具控制模型输出、拒绝和时序。纯 UI、安装、进程、Runner 独立任务和持久化契约按各自依赖执行。重复执行按用例身份归并。

| 本地复跑入口 | 已记录结果 |
| --- | --- |
| 历史五套入口 | 1,889/1,889 个登记身份通过，API/Reviewer 的 280 个经真实 JiuwenSwarm 和 Adapter |
| Desktop Chromium | 247/247 |
| Windows Electron | 96/96 |
| Desktop Store | 1/1 |
| 新增 Node 测试文件 | 181 个文件，1,453 个执行身份通过 |
| 新增 Python 进程测试 | 93/93 |
| macOS Electron / Seatbelt | 7 条已收集，实际执行需要 macOS |

各入口的复跑记录可能覆盖同一条交付用例。17 条 Native Agent 上下文专项仍需要 Native 执行。全量 JiuwenSwarm 验收仍未达成。Linux/Windows 的复跑明细见本地 `reports/st-expansion/full-replay-2026-12-05.md`。

### 静态门禁

L1 先按锁文件安装依赖，再核对组件边界、文档链接、测试目录和 E2E 环境元数据。Nightly 曾因 Miniflare 的 `workerd` 安装脚本未登记而阻塞，已按锁定版本登记，并在 Linux 干净目录验证冻结安装及 L1 的 4 项检查。新增产品源码登记对应测试证据，测试夹具和历史套件按测试源码归档。 [原 Nightly 静态检查](https://github.com/zhaochen39/sciencediscovery/actions/runs/47488176731/job/145574716690)

## 代码加固与回归追踪

最近一次完整复跑确认 7 项产品问题和 1 项测试基础设施问题，均修复并在原场景复验。相关内容包括 Electron 启动进度和连接重试、积分发送跨会话竞态、MCP 快速授权后的连通性检查、Runner 出网拒绝归因与私有环境隔离，以及 Code Engineer 的 CSV 扩展加载行为。基础设施修复保留 JiuwenSwarm 测试启动过程中的端点发现错误。

统一问题台账 `reports/st-expansion/defects.md` 记录复现条件、源码归因和修复证据。完整复跑对应 `STX-070` 至 `STX-077`，静态门禁对应 `STX-078` 和 `STX-079`。台账中的编号需按根因并与上游 Issue 对账后再集中提单。

统计对照提交 [`aee12f9d`](https://github.com/zhaochen39/sciencediscovery/commit/aee12f9d095e484b463a6fb0c70be6c437fa5dd6)。
