# The Stevin source: what is mounted

The `stevin` source is a built-in connector (`packages/mcp-sources/src/stevin.ts`). A stdio bridge
in `services/gateway` (`sciencediscovery_gateway.stevin_mcp`) forwards each call unchanged to
Stevin's own MCP server, `stevin-mcp`, on a loopback address with its bearer token.

| Part | Value |
| --- | --- |
| Connector id | `stevin` |
| Default enablement | off (`enabledByDefault: false`): a person enables it for a session |
| Configuration | `SCIENCE_AGENT_STEVIN_URL` (default `http://127.0.0.1:8620/mcp`) and `SCIENCE_AGENT_STEVIN_TOKEN`, in the API's environment |
| Tool names | `mcp__stevin__<tool>`, for the sixteen tools below |
| Finding a tool | `stevin_status`, `page_list` and `page_read` are preferred when a conversation is about Stevin, Lean or Mathlib; a tool not yet offered is found by name with `tool_search` (`select:mcp__stevin__row_request`) before its first call |
| Permission | each tool is a connector permission of its own (`stevin:<tool>`), except `row_request`, whose permission is per verb (`stevin:row_request.<verb>`): a standing grant for `formalise` does not cover `prove`; the person decides, once or as a standing grant |
| Citable records | `page_read` and `row_read` return rows as database records; a row's id is `stevin:<board>/<page>/<ref>` |
| Exports | a finished export lists its files as artifact candidates at `/files/<key>/<name>` on Stevin's origin; fetch them with `artifact_download` |
| A stopped Stevin, a wrong token, a refusal | one sentence in the tool's error, to relay as it stands |

## The sixteen tools

| Tool | What it does |
| --- | --- |
| `stevin_status` | Whether Stevin runs; its kernel's Lean toolchain and Mathlib revision; what consent turns off; the boards open to programs; what was spent against the daily limit; whether a hold is on |
| `page_list` | The boards and pages a program may reach |
| `page_create` | A new page on a board; returns its `url` |
| `page_read` | The page's rows in order, each with its marks |
| `row_write` | One row of a kind: definition, assumption, claim, question or note |
| `row_request` | Starts one of Stevin's verbs on a row (`formalise`, `prove`, and the others a record's `verbs` lists); returns a job at once. Spends Stevin's key |
| `row_read` | One row in full: the Lean statement and read-back, `gap`, the signature, the proof search, the certificate, the breakdown, answers, evidence, citations, jobs and their cost |
| `row_adopt` | A step or an idea of an answer becomes a row of its own, in the answer's words |
| `job_stop` | Stops a job that was started |
| `page_changes` | What changed on the page since a `seq`, waiting at most `wait_s` (up to 10) seconds; never waits for a job to end |
| `page_export` | The page as files: `archive` (re-checkable without Stevin), `claims` (Markdown), `report` (LaTeX and PDF) |
| `formalise` | Writes a row from a sentence and asks for its Lean statement in one step. Spends Stevin's key |
| `mathlib_search` | Declarations in the Mathlib of Stevin's kernel |
| `lean_compile` | Compiles a Lean file on that kernel; sets no mark |
| `row_offer_proof` | Offers a Lean proof of a signed statement; Stevin runs the full certificate check |
| `archive_recheck` | Runs the certificate check again on a page's archive; takes minutes |

How to use them, step by step, is in [conducting a page](conducting.md).

## Without the source

When the source is off for the session, MCP is off in Stevin, or no Stevin is configured, there
are no `mcp__stevin__` tools: call none of them and follow "Without the source" in `SKILL.md`.
Never name the machine that runs Stevin or a path on it in an answer; a page's `url` is the
person's to open, and is given to them.
