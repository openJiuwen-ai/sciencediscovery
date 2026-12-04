# Shell permission: what counts as "too complex"

Related issue: `#1692`. Implementation: `services/adapter/src/sciencediscovery_adapter/shell_structure_patch.py`, installed at interpreter start by `sitecustomize.py`.

The permission engine parses a shell command with tree-sitter and answers `too_complex` for anything it does not trust; the policy layer then escalates to `permission=ask` and the tool call is interrupted with `ToolInterruptException`, producing no output. On the pinned engine that bucket is **command substitution, process substitution, parameter expansion (`$var`, `${var}`, `$_`), real heredocs, subshells and command groups**, plus input the parser cannot read. Plain pipes, `;`-separated statements and PowerShell here-strings are **already `simple`** and never needed relaxing.

## Rule (agreed 2026-12-01; widened 2026-12-04)

- **Ordinary structure**: pipes, `;`-separated statements, variable expansion — keep the existing tier, do not ask;
- **Genuinely complex**: command substitution `$(…)`, process substitution `<(…)`, heredocs, subshells `(…)`, command groups `{ …; }`, and any command the parser cannot read — still `ask`; redirection on its own is already `simple`, but a command that would otherwise be relaxed stays `too_complex` when it also redirects (`cat ${HOME} > /tmp/out`);
- a command that also carries `&&`, `||`, `&` or `|&` is not relaxed, even when its only other structure is a pipe or an expansion;
- "ask but do not interrupt" is explicitly not the route.

The 2026-12-04 widening (variable expansion) is an owner decision: the reported PowerShell pipelines read `$_`, and the bash grammar cannot tell that apart from a program chosen by a variable. It was taken to fix #1692 in this release rather than waiting for the agent-core change.

## Implementation

`shell_structure_patch` narrows the engine at `_collect_tree_sitter_flags` — the seam `_parse_with_tree_sitter` resolves on every call, so an already-imported `tool_policy.parse_shell_for_permission` sees it:

- when the only thing that made the command `too_complex` is a parameter expansion — and the command carries none of `&&`, `||`, `&`, `|&` — that one flag is cleared; the engine's normal success path then returns `simple` with its full stage list. Pipes and `;` never reach that verdict, so they neither qualify a downgrade nor get cleared;
- no verdict is fabricated: the patch never builds a `simple` result itself, so a command whose stages cannot be extracted still takes the engine's own `too_complex` path;
- a command with no structural flags at all is untouched, so unreadable input (backtick continuation, parse errors) stays `too_complex`;
- each downgrade logs `permission.shell_ast.downgraded` with the operators it saw.

## Measured on the pinned version (openjiuwen 0.1.17 @ ad0c9df)

| Command | Flag that made it complex | Before | After |
|---|---|---|---|
| `Get-Process \| Where-Object {…} \| Select-Object -First 5` | `has_parameter_expansion` (`$_`) | `too_complex` | `simple`, 3 stages |
| `cat /tmp/a \| grep x` | — | `simple` | `simple` |
| `Get-ChildItem; Get-Date` | — | `simple` | `simple` |
| `@'…'@ \| Out-String` (here-string) | — | `simple` | `simple` |
| `cat ${HOME} \| wc -l` | `has_parameter_expansion` | `too_complex` | `simple` |
| `cat /tmp/a > /tmp/out` | — (redirection alone does not trigger it) | `simple` | `simple` |
| `cat ${HOME} > /tmp/out` | `has_parameter_expansion`; redirection blocks the relaxation | `too_complex` | `too_complex` |
| `cat $(ls) \| wc -l` | `has_command_substitution` | `too_complex` | `too_complex` |
| `diff <(ls a) <(ls b)` | `has_process_substitution` | `too_complex` | `too_complex` |
| `(cd /tmp && ls) \| wc -l` | `has_subshell` | `too_complex` | `too_complex` |
| `{ ls; } \| wc -l` | `has_command_group` | `too_complex` | `too_complex` |
| `echo a && cat /tmp/a \| wc -l` | — | `simple` | `simple`; the patch leaves it alone because of `&&` |
| ``Get-ChildItem ` `` (backtick continuation) | parse errors | `too_complex` | `too_complex` |
