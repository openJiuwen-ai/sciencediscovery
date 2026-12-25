# services/gateway — bundled Python MCP servers

**This is not a service.** It has no HTTP port, no FastAPI application, and the
start-up script does not launch it. The agent loop, model transport, MCP client,
and web providers all run natively in the Node control plane (see
[Agent backend](../../docs/en/developer-docs/agent-backend.md)).

What remains is the two bundled provider-facing MCP servers, the external-URL
registry they share, and the bridges to services a user runs on the same machine:

- `src/sciencediscovery_gateway/public_biomed_mcp.py` — public biomedical sources
- `src/sciencediscovery_gateway/uniprot_mcp.py` — UniProt records
- `src/sciencediscovery_gateway/external_urls.py` — the operator-visible URL registry
- `src/sciencediscovery_gateway/llm_wiki_mcp.py` — bridge to an LLM Wiki knowledge base
- `src/sciencediscovery_gateway/stevin_mcp.py` — bridge to a Stevin mathematics workspace

All of them speak MCP over stdio. The Node control plane spawns them as subprocesses
using this environment's interpreter (`resolveMcpPython()` in
`services/api/src/mcp/node-client.ts`), and remains authoritative for
governance, permissions, caching, and downloads.

`ink_read.py`, with its profiles in `ink_profiles.py`, is not an MCP server: the
API runs it once per reading to read handwriting with the
[`stevin-ink`](https://pypi.org/project/stevin-ink/) library. See
[Handwriting and sketches](../../docs/en/core/handwriting.md).

The package therefore depends only on `mcp` and `httpx` (and, for the
handwriting reader, on `stevin-ink`). It once installed the
`deerflow-harness` vendor package; that dependency, and the submodule it came
from, were removed once the agent loop and the web providers had moved into
Node. `services/gateway/tests/test_architecture_boundaries.py` fails if a
vendor reference reappears anywhere in the package.

## Setup

The repository run script provisions this environment automatically at
`<data dir>/envs/gateway` (Python 3.12 via `.python-version`). It is still
provisioned even though no gateway process is started, because the MCP servers
run from it.

For standalone development:

```bash
cd services/gateway
uv sync                                   # creates ./.venv
.venv/bin/python -m sciencediscovery_gateway.uniprot_mcp   # speaks MCP on stdio
```

## Tests

```bash
cd services/gateway && .venv/bin/python -m unittest discover -s tests
```
