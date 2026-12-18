# Agent guidance

This file covers alignment before coding only. Setup, test commands, PR and CI
procedure live in [CONTRIBUTING.md](CONTRIBUTING.md) and
[.agents/skills/](.agents/skills/); nothing here repeats them.

## Before editing code

For a change that is not an ordinary small fix, restate in 2–3 sentences what a
user will observe and how completion is judged, before writing code, in the
Issue thread or the plan comment. Then:

1. If a blocking ambiguity remains, ask one question and wait for the answer;
   do not guess.
2. Name the exact command or end-to-end journey that will prove the change
   works, so the same evidence can be reported afterwards.

Ordinary small fixes proceed directly: no plan, approval or review ceremony.

Frontend work in `apps/web` follows [apps/web/AGENTS.md](apps/web/AGENTS.md).
