# Shell 权限的「结构复杂」判定

关联 issue：`#1692`；实现：`services/adapter/src/sciencediscovery_adapter/shell_structure_patch.py`，由 `sitecustomize.py` 在解释器启动时挂接。

权限引擎用 tree-sitter 解析 shell 命令，凡是它不信任的结构都返回 `too_complex`，
策略层随即升级为 `permission=ask`，工具调用被 `ToolInterruptException` 中断、不产出任何结果。
在 pinned 引擎上，这一类只有**命令替换、进程替换、变量展开（`$var`、`${var}`、`$_`）、真正的 heredoc、子壳、命令组**，
以及解析器读不出的输入；普通管道、`;` 多语句、PowerShell here-string **本来就是 `simple`**，从来不需要放宽。

## 口径（2026-12-01 定；2026-12-04 放宽）

- **普通结构**：管道、`;` 多语句、变量展开 → 按原 tier 放行，不升 ask；
- **真正复杂**：命令替换 `$(…)`、进程替换 `<(…)`、heredoc、子壳 `(…)`、命令组 `{ …; }`、解析器读不出的命令 → 仍升 `ask`；仅重定向本来就是 `simple`，但它会阻止其它本可放宽的结构降级（如 `cat ${HOME} > /tmp/out` 仍为 `too_complex`）；
- 命令里若还带 `&&`、`||`、`&`、`|&`，即使其余结构只是管道或变量展开，也不放宽；
- 不采用「ask 但不中断」的路线。

2026-12-04 对变量展开的放宽是 owner 决定：#1692 报的 PowerShell 管线读 `$_`，bash 语法无法把它与「由变量决定跑哪个程序」区分开。为了让本版本真正修掉 #1692，接受这一放宽，而不是等 agent-core 上游。

## 实现

`shell_structure_patch` 选择 `_collect_tree_sitter_flags` 作为切点——`_parse_with_tree_sitter` 每次都会在该模块上查找它，所以已经被 `tool_policy` 绑定过的 `parse_shell_for_permission` 也能看到放宽：

- 只有当命令变成 `too_complex` 的唯一原因是参数展开、且命令里不含 `&&`、`||`、`&`、`|&` 时，才清掉这一个标记；引擎自己的成功路径随即返回 `simple`，并带上完整的分段列表。管道与 `;` 从不会触发该判定，因此既不构成降级理由，也不会被清掉；
- 不伪造结论：补丁从不自己构造 `simple` 结果，分段取不出来的命令仍走引擎自己的 `too_complex`；
- 完全没有结构标记的命令原样保留，因此反引号续行、parse errors 这类读不出的输入仍是 `too_complex`；
- 每次降级记录 `permission.shell_ast.downgraded` 日志，带上看到的 operators。

## 实测（pinned 版本 openjiuwen 0.1.17 @ ad0c9df）

| 命令 | 触发 complex 的标记 | 之前 | 之后 |
|---|---|---|---|
| `Get-Process \| Where-Object {…} \| Select-Object -First 5` | `has_parameter_expansion`（`$_`） | `too_complex` | `simple`，3 段 |
| `cat /tmp/a \| grep x` | — | `simple` | `simple` |
| `Get-ChildItem; Get-Date` | — | `simple` | `simple` |
| `@'…'@ \| Out-String`（here-string） | — | `simple` | `simple` |
| `cat ${HOME} \| wc -l` | `has_parameter_expansion` | `too_complex` | `simple` |
| `cat /tmp/a > /tmp/out` | —（仅重定向不触发） | `simple` | `simple` |
| `cat ${HOME} > /tmp/out` | `has_parameter_expansion`；重定向阻止放宽 | `too_complex` | `too_complex` |
| `cat $(ls) \| wc -l` | `has_command_substitution` | `too_complex` | `too_complex` |
| `diff <(ls a) <(ls b)` | `has_process_substitution` | `too_complex` | `too_complex` |
| `(cd /tmp && ls) \| wc -l` | `has_subshell` | `too_complex` | `too_complex` |
| `{ ls; } \| wc -l` | `has_command_group` | `too_complex` | `too_complex` |
| `echo a && cat /tmp/a \| wc -l` | — | `simple` | `simple`；补丁因 `&&` 不碰它 |
| ``Get-ChildItem ` ``（反引号续行） | parse errors | `too_complex` | `too_complex` |
