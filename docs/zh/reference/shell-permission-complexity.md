# Shell 权限的「结构复杂」判定（进行中）

关联 issue：`#1692`。

当前问题：普通的 PowerShell 命令（含管道 `|`、多语句 `;`、here-string）被权限引擎判成
`too_complex`，规则串为 `tiered_policy:shell_ast:too_complex`，工具随即被中断。

已定口径（2026-12-01）：**管道、多语句、here-string 属于普通结构，直接放行**（allow 或维持原 tier）；
只有重定向、子表达式调用外部命令等真正复杂的结构才升到 `ask`。不采用「ask 但不中断」。

本文档随实现更新：等定位到规则实现后，再把「放行清单」与「仍升 ask 的清单」写到同一处，并附上测试文件。
