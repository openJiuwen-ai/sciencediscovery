# 约束边界改动撤出与后续问题

状态：约束改动暂从 `perf/jiuwenswarm-tool-discovery` 撤出，待独立修复和验证后再决定合入。撤出用于恢复工具发现实验的对照条件，不代表放弃执行、引用和交付约束。

## 保留位置与撤出范围

- 独立分支：`fix/constraint-execution-boundaries`，提交 `5ee3b637d75c30d527cab4cbb0059c3ec6a91574`。
- 原合并：`e4079d21`，第一父提交为 `869aaafc`。
- 撤出方式：新增提交反向撤销上述合并相对第一父提交的改动，保留提交历史。
- 保留后续 `06be038a` 的验证码失败反馈和隐藏工具恢复提示。
- 撤出后的产品代码树已核对为 `869aaafc` 加 `06be038a` 的完整改动；本记录为另外增加的文档。

## 2026-12-05 发现的确定回归

### 引用校验路由未在实际启动时注册

`5ee3b637` 在 `services/memory-graph/src/sciencediscovery_memory_graph/server.py` 的 `if __name__ == "__main__": main()` 之后新增 `/query/validate-citations` 路由。

启动器通过 `python -m sciencediscovery_memory_graph.server` 启动服务。`main()` 中 `uvicorn.run(app, ...)` 阻塞，因此实际服务器运行期间不会执行后面的路由定义。不是安装了另一份旧源码，也不是提高超时或重试能解决的问题。

已核对的证据：

- 现场进程加载当前工作树，但 OpenAPI 缺少该接口。
- 后端日志重复出现 `POST /query/validate-citations HTTP/1.1 404 Not Found`。
- 离线将 `uvicorn.run` 替换为路由捕获函数，再以 `runpy.run_module(..., run_name="__main__")` 执行：启动时只有 37 个路由，没有校验接口；模拟服务器返回后才注册第 38 个路由。该复现没有启动监听端口或访问数据库。

后续修复：将入口调用放到所有路由定义之后；补模块启动入口的回归测试。原测试直接 import 模块并调用校验函数，无法发现这个入口顺序错误。

### 校验服务错误退化为不透明的工具错误

错误链为：

`declare_artifact → validateCitations → HTTP 404 → 抛出普通对象 → String(error) → [object Object]`

`MemoryGraphClient.postJsonWithBody` 抛出 `{status, code, message}` 对象；发布工具只针对 `ArtifactPublicationError` 保留结构化信息，其他错误在 ToolRegistry 中被转换成字符串。模型收到 `TOOL_EXECUTION_FAILED` 和 `[object Object]`，无法判断需要修复服务，转而重复改文件、参数或尝试发布探针文件。

后续修复：保留校验失败的状态、业务错误码与恢复提示；校验不可用时继续阻止报告发布，不能通过跳过引用检查来恢复成功状态。补 404、503、网络失败和非法响应的错误传递测试，并覆盖单文件与批量发布。

## 实验中的其他问题与变化

实验记录：本地 `.tmp/r/agent-nightly-only-v6/discovery`，标注版本 `06be038a`，三题各五次，单次上限 600 秒。对照 v5 为 `869aaafc`，每题一次。

- 15 次均超时。13 次已出现上述不透明发布错误；另两次主要消耗在检索，到临近超时才尝试发布，被引用段落检查拒绝，不能将全部超时都归因于 404。
- 15 个目标 Markdown 均已写出，但没有成功登记目标产物；成功登记的三个对象是排障时的 probe/test 文件，不能算作完成交付。
- 全批记录 40 次 `RATE_LIMITED`、12 次 `UNAUTHORIZED`、10 次 `TIMEOUT`；78 次 `TOOL_EXECUTION_FAILED` 包含其他工具错误，不能全部当作同一发布故障。
- 同一约束提交为运行安装 constraintPolicy，在 governed 模式隐藏 SDK 原生 Web/TODO 工具，转向平台 `web_search/web_fetch/update_plan`。两侧仍是 JiuwenSwarm executor，不能误判为切换到 Native executor。
- 因此 v6 从 SDK 的 `free_search/fetch_webpage` 转向 Brave/Jina 平台路径，遭遇 HTTP 429/403 等外部服务问题。v5 到 v6 不只包含最后两项反馈修复，不能直接用它们的耗时、token 或成功率评价延迟发现。
- 失败后改变参数仍可能反复调用发布，已有提醒没有让模型及时报告基础设施阻塞。恢复策略需区分可修正文稿的引用错误和无法通过修改文稿恢复的服务错误。

## 再次合入前的验证

1. 修复模块入口和结构化错误传递，按实际启动方式验证接口存在。
2. 覆盖有引用的报告成功发布、缺引用拒绝、校验服务不可用拒绝，检查版本与引用是否正确保存。
3. 明确 governed 模式是否应改变 Web/计划工具路径；对实际选择的提供商单独验证可用性与失败恢复。
4. 独立跑三题，检查研究内容、来源、最终产物以及失败恢复，不能仅检查文件已写出。
5. 比较时记录实际工具路径和约束模式，并匹配重复次数；不得把仅针对反馈修复的测试结果视作整个约束提交的集成验收。

再次合入需要新的显式提交操作：Git 已记录本次撤销合并，只重复合并原分支不会自动重新引入已撤销的祖先改动。届时应审查新增修复，再明确恢复相应改动。
