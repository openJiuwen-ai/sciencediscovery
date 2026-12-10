# 记忆读取：文件不存在统一返回 `file_not_found`

关联 issue：`#2135`；实现：`services/adapter/src/sciencediscovery_adapter/memory_file_not_found_patch.py`，由 `sitecustomize.py` 在 deep adapter 加载后挂接。

在 pinned 的 `openjiuwen`（0.1.17 @ `ad0c9df`）上，当路径通过 `validate_memory_path`、但对应文件不存在时，`read_memory` 与 `memory_get` 的答案并不一致：`read_memory` 泄漏 `'NoneType' object has no attribute 'content'`，`memory_get` 则以成功 + 空文本返回。两者都是上游函数，本仓库若不改 pinned wheel，就只能新增一条按件登记的上游兼容补丁。2026-12-10 的 owner 决定采用后者（方案②）：不改 wheel、不改依赖 pin、不等上游发布。

## 口径（2026-12-10 定）

- 路径能解析到记忆 workspace 内、但不是一个普通文件的，两个工具都只返回一个结构化错误：`success=false, error="file_not_found"`（结果里同时带解析后的 `path`）。
- 已存在的文件（包括空文件）保持原结果：`read_memory` 返回 `success=true` 和内容，`memory_get` 返回 `disabled=false` 和文本。
- 其它错误保持上游答案：非法路径（`..`、绝对路径、workspace 节点解析不到）、workspace/manager 未就绪、权限、sandbox 与传输错误，都不会被改写成 `file_not_found`。
- 不把记忆工具复制到 adapter。补丁只包住上游操作函数，除「路径合法但无文件」之外的判断仍由上游代码完成。

## 实现

`memory_file_not_found_patch` 包住 `openjiuwen.core.memory.lite.memory_tool_ops` 的两个模块属性：

- `read_memory_with_context` 返回 `{"success": false, "path": <resolved>, "content": "", "error": "file_not_found"}`；
- `memory_get_with_context` 返回同一错误，形状为 `{"success": false, "path": <resolved>, "text": "", "disabled": true, "error": "file_not_found"}`。

harness 工具（`openjiuwen.harness.tools.memory`）持有的是模块而不是函数，每次调用才读取属性；`ReadMemoryTool` 用 `success`、`MemoryGetTool` 用 `disabled` 映射工具结果，因此两个包装都会以 `success=false, error="file_not_found"` 到达工具输出。`memory_get` 同时带上 `success=false`，两种映射都得到同一答案。

切点选在调用时才解析的模块属性上，所以更早 import 了该模块的代码也能看到包装后的函数。

`sitecustomize.py` **不会** import 记忆包。import `openjiuwen.core.memory.lite` 会把记忆、embedding、解析器整条链拉起来（实测数秒），等于把冷启动开销重新放回补丁 `0010` 已经移走的 JiuwenSwarm listen 路径。补丁改为挂一个 meta-path finder：应用第一次 import 记忆模块时包装其 loader，在 `ensure_manager`/工具调用之前完成打补丁。这与 `shell_structure_patch.py` 使用同一套 import-hook 机制。

包装是幂等的（函数上的标记 + 模块 latch）；上游形态变化时记录 `memory.file_not_found.patch_seam_missing`，不猜。

## 在 pinned 版本上的实测（openjiuwen 0.1.17 @ ad0c9df）

真实 `Workspace` + 本地 `SysOperation` + 真实 `ReadMemoryTool` / `MemoryGetTool`：

| 场景 | 之前 | 之后 |
|---|---|---|
| `read_memory` 读 `missing.md` | `success=false`，错误 `'NoneType' object has no attribute 'content'` | `success=false`，错误 `file_not_found`，带解析路径 |
| `memory_get` 读 `missing.md` | `success=true`，`text=""`，`disabled=false` | `success=false`，错误 `file_not_found`，`disabled=true` |
| `read_memory` 读缺失的 `MEMORY.md` | NoneType 泄漏 | `success=false`，错误 `file_not_found` |
| `memory_get` 读缺失的日期文件 | `success=true`，空文本 | `success=false`，错误 `file_not_found` |
| `read_memory` 读已存在的 `note.md` | `success=true`，内容与行号 | 不变 |
| `memory_get` 读已存在的 `USER.md` | `disabled=false`，文本 | 不变 |
| 已存在的空文件 | `success=true`，空内容/文本 | 不变（不会变成 `file_not_found`） |
| 非法路径（`../x.md`） | 上游 `Invalid path: directory traversal not allowed` | 不变 |

## 覆盖范围

补丁只存在于以 `SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP=1` 装配、且 `PYTHONPATH` 带 adapter 包目录的 JiuwenSwarm 进程。源码/venv 启动路径都满足：`scripts/jiuwenswarm.sh`、`scripts/jiuwenswarm.mjs`、`scripts/start-stack.sh` 和桌面启动器 `services/launcher/src/jiuwenswarm.ts`。Issue 报告的 `tui` 渠道是同一进程内 gateway 的 `/tui` WebSocket 路由（`JIUWENSWARM_GATEWAY_URL=ws://127.0.0.1:<gateway>/tui`），因此这些启动方式都在覆盖范围内。

未覆盖：PyInstaller 冻结的 JiuwenSwarm 入口。`application/scripts/freeze/sd_runtime_hook.py` 只安装 MCP call-timeout hook，没有安装这份 adapter `sitecustomize`，冻结包仍走上游行为；这些进程之外的其它 `openjiuwen` 使用方也不受影响。上游 `memory_tool_ops.py` 的修复（读取结果无 data 时返回 `file_not_found`）仍然是这些路径所需要的，本补丁只是 pin 升级前在本仓库内的兼容修复。
