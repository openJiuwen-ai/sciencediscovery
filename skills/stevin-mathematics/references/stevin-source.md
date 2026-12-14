# The Stevin source: what is mounted

The `stevin` connector is described by the companion proposal (Issue #2525, "Stevin, a
Lean-checked mathematics workspace, as a built-in source"). This Skill and the Mathematician are
written against that manifest. Until it lands, the source is absent and the "Without the source"
section of `SKILL.md` applies.

## The contract this Skill assumes

| Part | Value |
| --- | --- |
| Connector id | `stevin` |
| Default enablement | off (`enabledByDefault: false`): a person enables it for a session |
| Transport | a stdio bridge in `services/gateway` (`sciencediscovery_gateway.stevin_mcp`), the same way `llm-wiki` reaches its local service |
| Configuration | `SCIENCE_AGENT_STEVIN_URL` (default `http://127.0.0.1:8620/mcp`) and `SCIENCE_AGENT_STEVIN_TOKEN` |
| Tools named by the proposal | `mcp__stevin__page_read`, `mcp__stevin__row_read`, `page_export` (the bridge declares Stevin's own tools and forwards each call unchanged) |
| Citable records | `mcp__stevin__page_read` and `mcp__stevin__row_read` are registered as `db_record`, so a row can be cited as evidence |
| Exports | a finished export offers its files as artifact candidates over a loopback address, `/files/<key>/<name>` on the configured origin |
| Availability | the source stays `ready` while Stevin is stopped; a stopped Stevin, a wrong token or one of Stevin's own refusals comes back as one sentence to relay |

Tool names above are the ones the proposal fixes. When the source is mounted, list the tools it
actually offers and use those names; when it is not, call none of them.

## What to do with each

- `page_read` — the page as rows, in order. Start here, before any statement is written.
- `row_read` — one row's full record: its typed ink, its Lean statement and read-back, its
  evidence, the steps of an answer, the cited passages, the notes on it. A row's record says what
  a proof relies on, so it is also how a proved row is cited.
- `page_export` — the person's export. The files are offered as artifact candidates; download
  them through the session's artifact route rather than reading a local path, and never name the
  machine that runs Stevin or a path on it in an answer.

## Keeping it current

The `stevin` connector and this Skill are separate proposals. Whichever lands second reconciles
them: if the connector id, a tool name, the default-enablement choice or the export address
differs, the connector's manifest wins and this reference is corrected in the same change. The
five mathematics Skills stay enabled by default; only the connector is off by default.
