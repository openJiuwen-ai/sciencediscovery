# CDR 分支同步主仓 main v1

下一次同步见 [v2](cdr-main-sync.v2.md)。

2026-12-01。将主仓 `openJiuwen-ai/sciencediscovery` 的 main
`56ffaa9db72676208660965b82273a1b85e7f6a4` 合入个人分支
`codex/cdr-sequence-search`。开始同步时分支为
`1a86ebb658903c0fbf19255531df5fc1f82045e5`；按用户后续通知，纳入新增提交，
最终以 `f88c3c6f5c0a466192a5479d55354169786617e2` 为分支父提交。
使用合并提交保留双方历史；不改变主仓 main。

## 保留的契约

- SYNC-001：保留 [CDR v4](evolve-cdr.v4.md) 的结构化模型回合和阶段工具、
  [v6](evolve-cdr.v6.md) 的多 worker 隔离和产物汇集、
  [v7](evolve-cdr.v7.md) 的探针解释器、
  [v8](evolve-cdr.v8.md) 的 bootstrap 和 Quality 准入及
  [v9](evolve-cdr.v9.md) 的失败轮恢复及 [v10](evolve-cdr.v10.md) 的正式路线提交。
  保留 `compare_preview_dispatch.py` 对比脚本。CDR 重启后仍不能续跑。
- SYNC-002：接入 main 的共享预算常量，同时在共享表中保留 CDR 的
  quiet=8000、thinking=32000 最低 token 数；默认 quiet 上限仍为 16000。
  CDR 不受 PUCT 的每 worker 最低四次扩展规则约束。
  NPU 仍保留 3600 秒候选时限及原有总预算；其他模式使用 main 的默认值。
- SYNC-003：保留 main 的取消分类和停止侧车逻辑。结构化回合与文本回合
  共用取消传输，取消不能误报为模型空回复，结构化消息和工具字段不能丢失。
  Runner 的容量、日志和结构发布端点保留，同时采用 main 的路径参数校验。
  参数草稿与测量产物发布通过 SessionStore 读取实时 Runner 选择，兼容 main 的注册清单。
- SYNC-004：保留测量和搜索摘要发布，即使起点最优也能查看测量产物；
  起点不作为新改进程序发布，未发布原因继续写入 main 的诊断日志。
- SYNC-005：同时保留分支的 MCP 就绪状态和内容过滤诊断，以及 main 的
  自动继续、网络授权、研究思路树等事件状态。内容过滤按
  [CF-001/002/003](../../designs/model-content-filter.v1.md) 处理。
- SYNC-006：回归夹具适配分支已有能力：配置搜索同时返回 PubMed 连接器和
  `pubmed-lookup` 技能；侧车探针用真实本地 HTTP 验证长调用传输和动态认证，
  不仅替换全局 fetch；发布诊断断言等待实际日志落盘，而非只等待运行状态。

## 验证要求

- WSL 完整构建和项目测试；既有失败与合并回归分别记录。
- Python CDR/RPC、completion 及 evolve 全量测试。
- API 预算、提案、编排、Runner 代理及 worker 回归；模型客户端、
  Runner/NPU 和桌面 CDR、事件状态、失败诊断回归。
- 检查合并提交同时包含原分支和 main 的历史，推送前复核远程分支没有变化。
- 使用独立验证目录；不重启用户服务，不修改用户运行数据或远程 NPU 作业。

## 验证记录

代码验证候选为 `4d5081cc90a91f0c7c04e65e64a02c7b229abad5`，
父提交分别为最新个人分支 `f88c3c6f` 和主仓 main `56ffaa9d`。
最终验证记录的文档更新不改变候选代码。
Windows 使用独立 clone；Linux 使用 `/root/sciencediscovery-cdr-main-sync-20261201`。

- WSL `pnpm build`、`pnpm typecheck` 通过；回归夹具调整后的
  `pnpm exec tsc -p tsconfig.tests.json` 也通过。x64 Runner SEA 构建通过。
- 最新 CDR/RPC/completion 定向回归 **158 通过**，包含用户新增的 CDR10 要求。
  evolve 全量 **706 通过、3 失败**，153.53 秒，未放宽断言、增加超时或跳过用例。
  三个失败已在合并前的原分支源码复现，分别是
  `test_failed_measurement_is_shared_by_shards_but_retried_next_attempt`、
  `test_repeat_prompt_bounds_history_and_large_values_without_forgetting_edits`、
  `test_a_candidate_that_rewrites_the_tests_at_run_time_gains_nothing`。
- 模型/共享预算 **53 通过**、API 预算/提案/编排/worker 等 **172 通过**、
  Runner/NPU **121 通过**、桌面相关 **206 通过**。
  夹具适配后的配置搜索、动态侧车认证、长探针、发布日志回归 **67 通过**。
- `pnpm test` 曾因独立目录缺 Runner SEA 先停在打包测试；补建后继续。
  为避免一个失败遮蔽后续包，另运行
  `pnpm --recursive --workspace-concurrency=1 --no-bail test`：
  **35 个包通过、3 个包失败，7,948 项通过、15 项失败**。
  此次全量发生在后续夹具适配和公开 API 环境补齐之前，不能称最终全量全绿。
- 桌面全量 **1,956 通过、1 失败**；失败的无 hover 侧栏用例及其 CSS
  与 main 一致。executor 的 Docker/SSH 集成因 `spawn docker ENOENT` 未通过。
  API 全量中的配置搜索、探针认证和发布日志失败随后已修复夹具并定向通过；
  两个子任务事件顺序断言和五个 Claude/ACP 沙箱夹具仍未通过，未声称其根因已修复。
- 公开 API 回归在固定候选及当前源码的实体 Python 环境上运行。
  演化路径 **通过**：PUCT/OpenEvolve 的 HTTP 524 重试、低 thinking effort 贯通、
  有分数结果与版本产物、空回复计费、停止和后续恢复。
  IdeaTree 的三种原生协议及子进程启动失败清理 **2/2 通过**。
  初次缺 Git 元数据、缺解释器、旧 editable 包的失败单独保留为环境排查记录，
  不将那些运行计为成功。
- 隔离 API 与 Runner 启动检查通过：公开 `liveness=ok`、认证健康 `status=ok`、
  桌面入口 HTTP 200、临时项目与首会话创建/精确删除通过。
  临时项目 `207c3eef-6a20-4510-850b-017f4adb03e0`、
  会话 `96d7ffb6-d416-4d80-840e-46b083de292c` 已清理，检查进程关闭。
- 没有重启用户服务、修改既有运行数据或运行远程 NPU 搜索。
  没有执行浏览器视觉检查或真实模型/硬件吞吐实验。
  完整项目验证仍有上述缺口。用户已明确确认接受这些验证缺口，
  同意提交并推送本次 main 同步；不将本次验证称为完整项目全绿。
