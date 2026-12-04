# Shell 权限的「结构复杂」判定

关联 issue：`#1692`；实现：`services/adapter/src/sciencediscovery_adapter/shell_structure_patch.py`，由 `sitecustomize.py` 在解释器启动时挂接。

权限引擎用 tree-sitter 解析 shell 命令，凡是它不信任的结构都返回 `too_complex`，
策略层随即升级为 `permission=ask`，工具调用被 `ToolInterruptException` 中断、不产出任何结果。
问题在于**管道 `|`、多语句 `;`、here-string `@'…'@` 也被算进这一类**——它们不改变跑哪个程序，
却让普通命令被判「结构过复杂」。

## 口径（2026-12-01 定）

- **普通结构**：管道、多语句、here-string → 按原 tier 放行，不升 ask；
- **真正复杂**：输入/输出重定向、命令替换 `$(…)`、进程替换、子壳 `(…)`、命令组 `{ …; }` → 仍升 `ask`；
- 不采用「ask 但不中断」的路线。

## 实现

`shell_structure_patch` 在解释器启动时包装 `openjiuwen…toolguard.shell_ast.parse_shell_for_permission`：

- 仅当结果为 `too_complex`、**且**带有普通结构标记（`has_pipeline` / `has_heredoc` / `has_compound_operators`）、
  **且**没有任何上述「真正复杂」标记时，降级为 `simple`；
- 解析器只是读不出命令（无任何结构标记，如反引号续行导致的 `parse errors`）时保持 `too_complex`，不做猜测；
- 降级时记录 `permission.shell_ast.downgraded` 日志（带原始 `reason` 与 `operators`）。

## 实测（pinned 版本，应用补丁前后）

| 命令 | 之前 | 之后 |
|---|---|---|
| `Get-Process \| Where-Object {…} \| Select-Object -First 5` | `too_complex` | `simple` |
| `@'…'@ \| Out-String`（here-string） | `too_complex` | `simple` |
| `Select-String -Path C:\\日志.txt -Pattern "错误" \| Select-Object -Last 8` | `simple` | `simple` |
| 多行语句 | `simple` | `simple` |
| ``Get-ChildItem ` ``（反引号续行，parse errors） | `too_complex` | `too_complex`（保持保守） |

命令替换 `$(Get-Date)` 仍为 `too_complex`。
