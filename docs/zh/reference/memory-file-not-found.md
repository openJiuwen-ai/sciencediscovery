# 记忆文件不存在时的错误形状

关联 issue：`#2135`；实现：`services/adapter/src/sciencediscovery_adapter/memory_tools_patch.py`，由 `sitecustomize.py` 在解释器启动时挂接。

pinned 上游（`openjiuwen` @ `ad0c9dfb`）的两个记忆工具对「文件不存在」的答复不一致：

- `read_memory` 在 `read_memory_with_context` 里读 `read_result.data.content`，文件缺失时 `data` 是 `None`，于是把 Python 的 `'NoneType' object has no attribute 'content'` 当作 `error` 返回；
- `memory_get` 的 `memory_get_with_context` 返回空正文、没有 `error`，工具层按 `disabled=False` 折算成 `success=true`。

调用方因此无法区分「文件不存在」和「工具内部故障」，也没有可分支的结构化错误码。

## 口径

- 记忆文件不存在 → **两个工具都返回** `success=false`、`error="file_not_found"`，并带上调用方给的 `path`；
- 不再出现 `success=true` + 空正文，也不再把 Python 异常文本当错误消息；
- 文件存在时的返回完全不变；
- 路径不合法（`..`、绝对路径）仍走引擎自己的拒绝，不折算成 `file_not_found`。

## 实现

两个工具在每次调用时都在 `openjiuwen.core.memory.lite.memory_tool_ops` 模块上解析 `read_memory_with_context` / `memory_get_with_context`，所以补丁包这两个函数：

- 先用引擎自己的 `validate_memory_path` 解析目标路径——路径被拒时原样交给引擎；
- 引擎先答，引擎自己的拒绝（路径、workspace、`sys_operation`）原样保留；只有当目标的 `stat` 报 `ENOENT`/`ENOTDIR` **且**引擎给的是不可用答复（`None` 的 `.content` 或 `memory_get` 的空帧）时才替换成结构化答复；权限错误或 I/O 错误不算「文件不存在」；
- `memory_get` 的工具层（`MemoryGetTool.invoke`）用 `disabled` 而不是 payload 里的 `success` 折算成功与否，所以额外包了这一层：payload 带上 `file_not_found` 时把它记为 `success=false`，其余结果保持引擎的映射；
- 补丁幂等；上游改了形状、找不到这两个函数时只记 `memory.tools.patch_seam_missing` 警告并保持原样，不猜。

## 覆盖范围（如实）

- 补丁只在 **JiuwenSwarm 进程**内生效：`services/launcher/src/jiuwenswarm.ts` 的启动环境把 adapter 目录放进 `PYTHONPATH` 并设置 `SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP=1`，`sitecustomize` 据此装配；
- issue 报的 **`tui` 渠道**就是该进程：同一个启动环境把 `JIUWENSWARM_GATEWAY_URL` 指向 `ws://127.0.0.1:<gatewayPort>/tui`，TUI 的会话在该进程里跑，所以这条可达路径在两个工具上都已被统一；
- 冻结的 **`sd-jw` 入口**通过 runtime hook（`application/scripts/freeze/sd_runtime_hook.py`，冻结形态下 `sitecustomize` 的替代）安装同一补丁；
- **agent-teams 工具包**（`openjiuwen.agent_teams.memory.member_memory_toolkit`）在 import 时按名绑定这两个函数，所以补丁在安装时导入该模块并重指它的两个模块全局名——**即使在补丁之前就已导入，也会被替换**；仍保持未包装的，是在补丁运行前用 `from ... import` 把这两个名字复制进自己命名空间的模块；
- **不覆盖**：不经上述任一 hook 的宿主（例如直接 `import openjiuwen` 的独立脚本或单测），以及 `sys_operation` 不指向本地文件系统的部署——本仓库的记忆目录是工作区里的本地目录，判断基于本地路径的 `stat`，若将来把它换成远端文件系统，这里要跟着改。

## 实测

`services/adapter/tests/test_memory_tools_patch.py`（stub 引擎，形状与 pinned 版本一致）：

| 用例 | 断言 |
|---|---|
| 未打补丁时的差异（缺陷复现） | `read_memory` 的 error 含 `NoneType`；`memory_get` 的工具层 `success=true` 且无 error |
| 两个工具回答不存在的文件 | 两者都是 `success=false` + `error="file_not_found"`，`path` 原样带回；工具层也是 `success=false` |
| 文件存在时回归 | 两者仍读到正文，`success=true`、`error=None` |
| 目录外路径 | 仍是引擎自己的拒绝，不等于 `file_not_found` |
| 幂等 / 切点缺失 | 重复应用不改函数对象；切点缺失时保持原样并只告警 |

`services/adapter/tests/test_adapter_sitecustomize.py` 另外在真实 `PYTHONPATH` 形状下跑一次解释器启动，断言 hook 确实装上了这两个补丁。
