# Shell permission: what counts as "too complex"

Related issue: `#1692`. Implementation: `services/adapter/src/sciencediscovery_adapter/shell_structure_patch.py`, installed at interpreter start by `sitecustomize.py`.

The permission engine parses a shell command with tree-sitter and answers `too_complex` for anything it
does not trust; the policy layer then escalates to `permission=ask` and the tool call is interrupted with
`ToolInterruptException`, producing no output. **Pipes (`|`), multi-statement (`;`) and here-strings
(`@'…'@`) were counted in that bucket** even though they do not change which program runs.

## Rule (agreed 2026-12-01)

- **Ordinary structure**: pipes, multi-statement, here-strings — keep the existing tier, do not ask;
- **Genuinely complex**: input/output redirection, command substitution `$(…)`, process substitution,
  subshells `(…)`, command groups `{ …; }` — still `ask`;
- "ask but do not interrupt" is explicitly not the route.

## Implementation

`shell_structure_patch` wraps `openjiuwen…toolguard.shell_ast.parse_shell_for_permission` at interpreter start:

- only a `too_complex` result that carries an ordinary-structure flag (`has_pipeline`, `has_heredoc`,
  `has_compound_operators`) **and** none of the "genuinely complex" flags is downgraded to `simple`;
- a command the parser merely failed to read (no structural flags at all, e.g. backtick continuation
  producing `parse errors`) stays `too_complex` — the patch never guesses;
- each downgrade logs `permission.shell_ast.downgraded` with the original `reason` and `operators`.

## Measured on the pinned version, before and after the patch

| Command | Before | After |
|---|---|---|
| `Get-Process \| Where-Object {…} \| Select-Object -First 5` | `too_complex` | `simple` |
| `@'…'@ \| Out-String` (here-string) | `too_complex` | `simple` |
| `Select-String -Path C:\\log.txt -Pattern "error" \| Select-Object -Last 8` | `simple` | `simple` |
| multi-statement script | `simple` | `simple` |
| ``Get-ChildItem ` `` (backtick continuation, parse errors) | `too_complex` | `too_complex` (kept conservative) |

Command substitution `$(Get-Date)` stays `too_complex`.
