# Install Neo4j and configure ScienceMemory

ScienceMemory is an optional ScienceDiscovery feature that stores a session's research goal, each task, the code run, the files produced, and each cited assertion in the final report with its supporting evidence as a graph, making "where did this conclusion come from" traceable and clickable. New source, Docker, and single-file installations start the memory-graph service automatically; the local-file backend needs no Neo4j installation. The single-file payload includes the service and its Python dependencies. If that optional service fails to start, the launcher reports the error and continues without ScienceMemory.

## Single-file releases

Run `ScienceDiscovery serve` as usual. Memory data is stored in `<data-dir>/memory-graph/`, outside the extracted payload, and survives application upgrades. No host Python or Neo4j installation is required for this sidecar. Existing installations that disabled memory in **Settings → Scientific memory** must enable it again there; saved settings are not overwritten.

- Set `SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE=0` to skip the sidecar.
- Use `SCIENCE_AGENT_MEMORY_GRAPH_PORT` (default `17674`) for parallel instances and `SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR` to reuse an existing graph directory. No graph data is moved automatically.
- The bundled service binds only to `127.0.0.1`. The launcher supplies a random internal token shared with the API; it is not the browser login token.
- To connect an independently managed service, set `SCIENCE_AGENT_MEMORY_GRAPH_URL` and the matching `SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN`. The launcher will not start or stop that external service.
- After a sidecar failure, correct the cause and restart. Older payload overrides without the service retain the unavailable default unless an external URL is configured.

> This guide covers the built-in local store, how to install Neo4j and point the backend at it, and how to use ScienceMemory in the frontend. For the feature's architecture, node/edge types, and API, see [ScienceMemory](../developer-docs/science-memory.md); for environment variables and ports, see the [configuration reference](../reference/configuration.md).

## 0. Zero setup: the local file store

ScienceMemory needs no external service. By default (local file storage) the graph is kept by the memory-graph sidecar itself and persisted as plain text under:

- `<data-dir>/memory-graph/` when the stack is started by `scripts/start-stack.mjs` (the desktop host process) or by the single-file launcher (`ScienceDiscovery serve`), where `<data-dir>` is `SCIENCE_DISCOVERY_DATA_DIR` (by default `.sciencediscovery-data/`; the former `SCIENCE_AGENT_DATA_DIR` is still read as a logged compatibility fallback);
- `~/.science-agent/memory-graph/` when the sidecar runs under `scripts/start-stack.sh` (the source and Docker entry point) or is launched directly — that is the service's own default.

`SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR` overrides either default verbatim, and no graph is moved automatically: an installation whose graph is still at `~/.science-agent/memory-graph/` opens an empty store once it is started through an entry point that passes `<data-dir>/memory-graph`. To keep the old graph, point `SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR` at it (or move the directory) before the first start.

The store holds:

- `nodes.jsonl`: one JSON line per node (`id`, `labels`, `props`); a deleted node is a `{"id": ..., "deleted": true}` line.
- `edges.jsonl`: one JSON line per relationship (`id`, `type`, `src`, `dst`, `props`).

Replay is last-write-wins per `id`, so the files are append-only, survive a crash mid-write (a torn last line is skipped), and are compacted when they are loaded. You can `grep` or `jq` them, diff them, or attach them to a bug report. One store holds all sessions; every node carries its `session_id`. `/health` reports `{"status": "healthy", "backend": "local"}`.

The backend is a backend setting (`backend` is `local` or `neo4j`), selected through `PUT /api/memory/settings`; the Neo4j address, user, and password are set through the same endpoint (section 2). Saving the credentials alone never switches stores, and a selected but unreachable Neo4j stays `degraded` instead of silently falling back, so the two histories never diverge. `SCIENCE_AGENT_MEMORY_GRAPH_BACKEND` (`local` or `neo4j`) only sets the sidecar's value before the API's first push.

The local store suits single-user and per-session graphs of a few thousand nodes. Choose Neo4j for larger or shared deployments, or for the Neo4j Browser. To move history from the local store into Neo4j (one-way, idempotent):

```bash
NEO4J_PASSWORD=yourpassword python -m sciencediscovery_memory_graph.export_to_neo4j \
  --http http://127.0.0.1:7474 --user neo4j
```

The rest of this guide is only needed if you want Neo4j.

## 1. Optional: install Neo4j

You need:

- a Neo4j 5.x server (Community edition is enough);
- its HTTP port 7474 reachable by the ScienceDiscovery process (both default to the same machine, loopback);
- the username (default `neo4j`) and password.

> Note: the connection uses Neo4j's HTTP port (7474), not the Bolt port (7687). The Bolt port is never configured. A Neo4j install exposes HTTP on 7474 and Bolt on 7687; ScienceMemory only uses the former.

### 1.1 Option A: Docker (recommended, simplest)

This is the quick start the UI itself suggests. On a machine with Docker:

```bash
docker run -d --name neo4j \
  -p 7474:7474 -p 7687:7687 \
  -e NEO4J_AUTH=neo4j/yourpassword \
  -v neo4j-data:/data \
  neo4j:5
```

- `-e NEO4J_AUTH=neo4j/yourpassword` sets the initial username (fixed `neo4j`) and password on first start. Replace "yourpassword" with your own strong password; you will enter it in ScienceDiscovery's **Settings → Scientific memory** next.
- `-p 7474:7474` exposes the HTTP port ScienceMemory connects to.
- `-v neo4j-data:/data` persists graph data in a Docker named volume, so deleting the container keeps the data.

Wait about thirty seconds, then open <http://127.0.0.1:7474>. If the Neo4j Browser login page loads, Neo4j is ready (log in with `neo4j` / your password to verify).

If you want Neo4j to start and stop alongside ScienceDiscovery, add the Neo4j container to your own Compose file. Do not edit ScienceDiscovery's bundled `docker-compose.yml`, which only carries ScienceDiscovery itself.

### 1.2 Option B: native Linux install (when you don't want Docker)

On Debian/Ubuntu, add the official Neo4j repository and install via apt:

```bash
# Import the Neo4j signing key and repository
sudo install -d /etc/apt/keyrings && \
wget -qO- https://debian.neo4j.com/neotechnology.gpg.key | \
  sudo gpg --dearmor -o /etc/apt/keyrings/neotechnology.gpg
sudo chmod a+r /etc/apt/keyrings/neotechnology.gpg
echo "deb [signed-by=/etc/apt/keyrings/neotechnology.gpg] https://debian.neo4j.com stable latest" | \
  sudo tee /etc/apt/sources.list.d/neo4j.list
sudo apt-get update && sudo apt-get install -y neo4j
```

> Verify the key download URL and repository URL against the [official Neo4j install guide](https://neo4j.com/docs/operations-manual/current/installation/linux/debian/). Steps differ by distribution; RHEL/openEuler uses `dnf`, Alpine uses `apk`.

After installing, set the initial password and start:

```bash
sudo neo4j-admin dbms set-initial-password yourpassword   # first-time setup
sudo systemctl enable --now neo4j                          # enable + start now
```

Verify at <http://127.0.0.1:7474> as above. For remote access or custom ports edit `/etc/neo4j/neo4j.conf` and `sudo systemctl restart neo4j`, but local loopback defaults need no changes.

### 1.3 Verify Neo4j is ready

Regardless of install method, confirm both:

1. `curl -s http://127.0.0.1:7474` returns JSON (including `neo4j_version`);
2. you can log in to <http://127.0.0.1:7474> with `neo4j` / your password.

Neo4j does not need to start in lockstep with ScienceDiscovery, but it must be online whenever ScienceMemory writes or reads the graph. If Neo4j is temporarily unreachable, ScienceMemory degrades silently: no errors, no blocked conversation.

## 2. Enable and check ScienceMemory in Settings

The storage backend and the Neo4j connection are backend settings; the Desktop **Settings → Scientific memory** page only exposes the memory switch and live status. It does not show storage-backend or Neo4j address/user/password fields.

### 2.1 Open settings

1. Open the ScienceDiscovery Desktop client (default <http://127.0.0.1:4310>) and sign in.
2. Click **Settings** at the bottom of the left rail to open the settings panel.
3. Select **Scientific memory** under the **Intelligence** category in the left-hand group list.

### 2.2 Controls on the page

| Control | Behavior | Default |
|---|---|---|
| Enable scientific memory (toggle) | Turns recording and reading off; existing graph data stays | On (a new installation; off in Docker) |
| Status and **Check again** | While the toggle is on, shows the memory service's current status and lets you check again; hidden while off | — |

- The status labels come from `/api/health`'s `memoryGraph`: **Running** (`healthy`), **Cannot connect** (`degraded`; the API value `needs-password` also appears as this), **Credentials rejected** (`unauthorized`), and **Status unknown** (read failed). While the toggle is off, the page shows no status line. Status refreshes every 15 seconds.
- The password is write-only. The backend encrypts it with AES-256-GCM into the data directory; the browser never gets the plaintext back. Saving a password does not enable the toggle; switch it on separately.
- To select the Neo4j backend, call the authenticated `PUT /api/memory/settings` with `backend: "neo4j"`, `neo4jHttp`, `neo4jUser`, and write-only `neo4jPassword` (`null` removes the password). On save, the backend pushes the backend choice and connection details to the memory-graph sidecar over a loopback, Bearer-protected internal endpoint. If the sidecar restarts on `local`, the settings read tries to push the chosen backend again.
- At startup, `SCIENCE_AGENT_MEMORY_GRAPH_BACKEND` (`local` or `neo4j`) only sets the sidecar's value before the API's first push; `SCIENCE_AGENT_MEMORY_GRAPH_NEO4J_PASSWORD` in `.env` is only a one-time password seed for older installations.

### 2.3 Confirm it connected

Open **Settings → Scientific memory** and read the status beside the switch; select **Check again** when needed. **Running** means the selected store is usable. You can also click a citation chip in a report: when memory is off, unreachable, or rejecting the internal token, the memory card explains which case applies.

## 3. Use ScienceMemory in the frontend

With the toggle on and status **Running**, a session's task chain, artifacts, and citation chain are mirrored into the graph automatically as the session runs. The frontend is read-only. All read requests are reverse-proxied through the control API to the sidecar; the browser never talks to 7474 or 17674 directly.

### 3.1 Open the memory card from a report citation

Citation chips in the final report are clickable:

- An evidence, uploaded-data, or database-record chip (for example `[evidence1]` or `[sourcefile1]`) opens the **Scientific memory** card. The card has **Preview** and **Provenance** tabs: the first shows the evidence content and source excerpt, the second lists upstream sources as cards (the paper, uploaded file, or web page the evidence came from), so each conclusion can be checked link by link. An uploaded-file source preview is snapshot-first: it resolves the SourceFile's recorded `content_hash` to a matching artifact version or matching workspace bytes and shows the cited snapshot even after the file is edited or a newer version is published; when no cited snapshot resolves, it labels the latest content as drifted instead of silently substituting it. An Evidence record can be deleted from the card; a report that still cites it keeps opening, but the citation shows "not found".
- An artifact chip (for example `[artifact1]`) opens the artifact itself, not the memory card.
- When the memory service is unavailable, rejects the internal token, or the toggle is off, the card explains that case and offers Retry or **Open scientific memory settings**.

The current client has no graph canvas or standalone memory browser. To query nodes or chains programmatically, use the control API described in [ScienceMemory](../developer-docs/science-memory.md).

## 4. Citation chips in reports

With ScienceMemory on, the agent's final summary report carries clickable `[alias]` chips. Each chip in the report body corresponds to a piece of cited content: evidence extracted from a paper or uploaded PDF, an uploaded data file, a database record, or an artifact produced by code. An evidence/file chip opens the memory card; an artifact chip opens the artifact itself. A chip-less report is treated as incomplete.

## 5. Troubleshooting

| Symptom | What to check |
|---|---|
| Settings shows "Cannot connect" (`degraded`) | The sidecar is unreachable, or Neo4j is selected but Neo4j is down, port 7474 is blocked, the password is missing, or the address/password is wrong. `curl -s http://127.0.0.1:7474` for JSON; check `docker ps` / `systemctl status neo4j`; then select **Check again**. |
| Settings shows "Credentials rejected" (`unauthorized`) | The memory service answers but rejects the internal token the API uses. Make sure the API and the sidecar share the same `SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN`, then retry. |
| Settings shows "Status unknown" | Reading `/api/health` failed. Check that the API process is running and retry. |
| Changed `src` but rerun shows old behavior | After editing source you must `pnpm build` and restart, or you run the stale build. |
| Graph is empty | This session has produced no execution events yet (the task chain is mirrored only when code runs / literature searches complete). Run a task first. |
| Can't reach host Neo4j from Docker | With loopback, `127.0.0.1:7474` means the container itself. Set the Neo4j HTTP address to something reachable from inside the container (for example `host.docker.internal:7474` or the host IP), and make sure Neo4j listens beyond loopback. |

## 6. Next

- Architecture, node/edge types, full API: [ScienceMemory](../developer-docs/science-memory.md)
- End-to-end literature survey case (with ScienceMemory in action): [Literature research case guide](../domains/literature-research.md)
- Environment variables, ports, data layout: [Configuration reference](../reference/configuration.md)
