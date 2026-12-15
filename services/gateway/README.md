# services/gateway — bundled Python MCP servers

**This is not a service.** It has no HTTP port, no FastAPI application, and the
start-up script does not launch it. The agent loop, model transport, MCP client,
and web providers all run natively in the Node control plane (see
[Agent backend](../../docs/en/developer-docs/agent-backend.md)).

What remains is the two bundled provider-facing MCP servers and the external-URL
registry they share:

- `src/sciencediscovery_gateway/public_biomed_mcp.py` — public biomedical sources
- `src/sciencediscovery_gateway/uniprot_mcp.py` — UniProt records
- `src/sciencediscovery_gateway/external_urls.py` — the operator-visible URL registry

Both speak MCP over stdio.

It also holds one module that is not an MCP server: the handwriting reader,
`src/sciencediscovery_gateway/ink_read.py`, with its profiles in
`ink_profiles.py`. The API runs it once per reading
(`python -m sciencediscovery_gateway.ink_read`, a JSON request on stdin, one
JSON answer on stdout), as it runs the paper worker. It imports the
`stevin_ink` library (the `stevin-ink` package in
[Stevin's repository](https://github.com/ThinkFlowLab/stevin/tree/main/ink), published on PyPI), a dependency
of this package; where it is missing all the same the module says so (exit 3, and `--profiles` reports
`available: false`). It makes one model call per reading (`read_items`, stevin-ink 1.2 or later), in the interface's language when the request names it,
to the API's loopback grant for that reading, never to a provider with a key. Everything assumed of the library is
in those two files; `tests/test_ink_read.py` runs them against a fake library, and checks that the installed
library has the names they use.
See [Handwriting and sketches](../../docs/en/core/handwriting.md). The Node control plane spawns them as subprocesses
using this environment's interpreter (`resolveMcpPython()` in
`services/api/src/mcp/node-client.ts`), and remains authoritative for
governance, permissions, caching, and downloads.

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
