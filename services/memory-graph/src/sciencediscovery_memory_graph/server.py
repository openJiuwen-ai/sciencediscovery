# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
# http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""FastAPI app: health, write hooks, subgraph read, password push.

Routes:

- ``GET /health`` → ``{status}`` (healthy/degraded/disabled/needs-password) + ``backend`` (local/neo4j)
- ``GET /internal/ping`` (Bearer) → ``{status: "ok"}``; authenticated liveness that
  touches no graph data, for the API's status line
- ``POST /observe/execution`` (Bearer) → upsert one execution's nodes + edges
- ``POST /observe/tool-call`` (Bearer) → unified upsert ticket for any tool
  call's ToolCall + Paper/WebPage/DbRecord products (broker/recorder are the
  only callers; the legacy ``/observe/mcp-search`` endpoint no longer
  exists)
- ``POST /observe/session-first-message`` (Bearer) → upsert ResearchGoal from
  a session's first user message (passive fallback, one goal per session)
- ``POST /observe/upload-file`` (Bearer) → upsert a SourceFile node (an
  uploaded input file) + a ``feeds`` edge to ResearchGoal (fire-and-forget)
- ``GET /subgraph?session_id=...`` (Bearer) → ``{nodes, edges, total, truncated}``
- ``POST /query/by-node-type`` (Bearer) → filter nodes by label(s)
- ``POST /query/by-edge-type`` (Bearer) → filter edges by type(s) + endpoint nodes
- ``POST /query/match`` (Bearer) → full-graph case-insensitive substring search
- ``POST /query/chain`` (Bearer) → preset upstream↔downstream chain from a node
- ``POST /trace/provenance`` (Bearer) → ordered provenance chain + ``broken``/``truncated``/``reason`` (reviewer authenticity check)
- ``POST /cleanup/session`` (Bearer) → soft-mark that session's Artifact
  versions + physically delete its private nodes (called after deleteSession)
- ``POST /cleanup/project`` (Bearer) → physically delete all of a project's
  nodes, keyed by its session-id snapshot (called after deleteProject)
- ``POST /delete/node`` (Bearer) → physically delete one whitelisted node
  (currently Evidence) and its edges, scoped by an optional ``session_id``
- ``POST /internal/neo4j-password`` (Bearer) → push plaintext password, run
  ``ensure_schema()`` if reachable

Loopback only. Bearer via ``SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN``.
"""

from __future__ import annotations

import hashlib
import os
from typing import Any, Literal
from uuid import uuid4

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .auth import require_internal_token
from ._cypher import CypherBudgetExceeded
from .constraints import ensure_schema
from .logging_config import get_logger
from .backend import handle
from .persistence import (
    DELETABLE_NODE_TYPE_KEYS,
    _normalize_link,
    arxiv_page_id,
    declare_claim,
    declare_evidence,
    delete_node_graph,
    delete_project_graph,
    delete_session_graph,
    link_claims_to_report,
    reproject_artifacts_graph,
    upsert_artifact_version,
    upsert_execution,
    upsert_session_first_message,
    upsert_source_file,
    upsert_subagent,
    upsert_tool_call,
)
from .search_graph import bind_subtask, get_search_graph, link_search_artifacts, upsert_search_progress
from .query import (
    _BUTTON_CHAIN_HOPS,
    by_edge_type,
    by_node_type,
    chain_exists,
    get_artifact_provenance,
    get_chain,
    get_group_expansion,
    get_scope_expansion,
    get_subgraph,
    get_trace,
    get_web_page_content_hash,
    query_match,
)

log = get_logger("server")

app = FastAPI(title="sciencediscovery-memory-graph")


class PackageScope(BaseModel):
    session_ids: list[str]


class PackageNode(BaseModel):
    id: str
    labels: list[str]
    properties: dict[str, Any]


class PackageEdge(BaseModel):
    source: str
    target: str
    type: str
    properties: dict[str, Any]


class PackageSnapshot(PackageScope):
    nodes: list[PackageNode]
    edges: list[PackageEdge]


@app.post("/internal/research-package/export", dependencies=[Depends(require_internal_token)])
def export_research_package(body: PackageScope) -> dict[str, Any]:
    from .research_package import export_snapshot
    try:
        return export_snapshot(body.session_ids)
    except (ValueError, RuntimeError) as exc:
        log.warning("research package graph export failed: %s", exc)
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.post("/internal/research-package/import", dependencies=[Depends(require_internal_token)])
def import_research_package(body: PackageSnapshot) -> dict[str, bool]:
    from .research_package import import_snapshot
    try:
        import_snapshot(body.session_ids, [node.model_dump() for node in body.nodes],
                        [edge.model_dump() for edge in body.edges])
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return {"ok": True}


@app.post("/internal/research-package/validate", dependencies=[Depends(require_internal_token)])
def validate_research_package(body: PackageSnapshot) -> dict[str, bool]:
    from .research_package import validate_snapshot
    try:
        validate_snapshot(body.session_ids, [node.model_dump() for node in body.nodes],
                          [edge.model_dump() for edge in body.edges])
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    from .backend import handle
    if not handle().is_reachable():
        raise HTTPException(status_code=503, detail="Memory graph is unavailable")
    return {"ok": True}


@app.post("/internal/research-package/discard", dependencies=[Depends(require_internal_token)])
def discard_research_package(body: PackageScope) -> dict[str, bool]:
    from .research_package import discard_snapshot
    try:
        discard_snapshot(body.session_ids)
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return {"ok": True}


@app.exception_handler(CypherBudgetExceeded)
async def _query_budget_exceeded(_request: Request, _exc: CypherBudgetExceeded) -> JSONResponse:
    return JSONResponse(status_code=503, content={"detail": {
        "code": "memory_graph_query_limit",
        "message": "Memory graph query exceeded its local work or time limit",
    }})

# Node/edge label vocabularies for request validation, so a bad_request
# response is returned before any Cypher runs. The union of upstream's set
# (``contains`` — subagent scope→child; ``SubTask`` kept as the external
# compatibility name for the Task/ToolCall split) and the evolve search's
# (SearchRun/SearchNode/SearchCell and the search-structure edges).
# ``stated_in`` links a Claim to the report Artifact it is stated in.
# ``feeds`` links an uploaded SourceFile to its ResearchGoal (SourceFile →
# ResearchGoal).
_NODE_LABELS = {"ResearchGoal", "SubTask", "Task", "ToolCall", "Paper", "Evidence", "Claim",
                "Code", "Artifact", "SearchRun", "SearchNode", "SearchCell", "SourceFile",
                "WebPage", "DbRecord"}
_EDGE_TYPES = {"next", "produces", "extracts", "supports", "stated_in", "supersedes", "input",
               "contains", "searches", "root", "expands", "inspires", "elected", "occupies", "feeds"}


def _error(code: str, http: int, message: str, instruction: str | None = None) -> None:
    """Raise an HTTPException with a uniform ``{code, message, instruction?}``
    envelope. Keeping one shape lets the Node API reverse-proxy and the frontend
    handle every validation failure the same way. ``instruction`` is an
    actionable next step surfaced to the LLM (absent for availability failures
    where there is nothing to fix at the call site).
    """
    detail: dict[str, Any] = {"code": code, "message": message}
    if instruction:
        detail["instruction"] = instruction
    raise HTTPException(status_code=http, detail=detail)


# --- Health -----------------------------------------------------------------

@app.get("/health")
def health() -> dict[str, str]:
    driver = handle()
    if driver.kind == "local":
        reachable = driver.is_reachable()
        status = "healthy" if reachable else "degraded"
        log.info("health: local file store %s, memory graph %s",
                 "available" if reachable else "unavailable", status)
        return {"status": status, "backend": "local"}
    if not driver.has_password:
        log.info("health: no Neo4j password yet, waiting for the API to push one")
        return {"status": "needs-password"}
    reachable = driver.is_reachable()
    status = "healthy" if reachable else "degraded"
    log.info("health: Neo4j %s, memory graph %s",
             "reachable" if reachable else "unreachable", status)
    return {"status": status, "backend": "neo4j"}


@app.get("/internal/ping", dependencies=[Depends(require_internal_token)])
def internal_ping() -> dict[str, str]:
    """Authenticated liveness for the API's status line.

    The status row has to answer two different questions: is the store healthy
    (``/health``), and can this installation authenticate (this route). It must
    not ask them with a graph query: ``by_node_type`` scans the whole node set,
    so on the local backend a large graph exceeds the interpreter's query work
    budget and answers HTTP 503 ``memory_graph_query_limit`` — a healthy,
    authenticated service would then look unreachable. This route touches no
    graph data and is O(1), so the verdict depends only on the internal token.
    """
    return {"status": "ok"}


# --- Write: observeExecution ------------------------------------------------

class ProducedArtifact(BaseModel):
    artifact_id: str
    path: str | None = None
    version: int | None = None
    media_type: str | None = None
    # Mirrors SessionStore's ScientificArtifact.logicalName onto the graph node
    # (UI renders "squares.csv" from this). Carries the same value as ``path``
    # today (Node-side logicalName == logicalPath) but is a distinct field for
    # schema alignment.
    logical_name: str | None = None
    project_id: str | None = None
    # Composite-key pairs ``{artifact_id, version}`` for the Artifact versions
    # this Code run read as inputs — drives the ``input`` edge (Artifact→Code)
    # in upsert_execution. Absent/None when the run read no other artifacts.
    # MUST be declared explicitly: Pydantic v2 defaults to extra="ignore", so
    # an undeclared field is silently dropped at validation — model_dump() then
    # omits it and the ``input`` edge never gets built (the bug this field fixes;
    # see docs/memory-graph-derived-from-impl.md §0.1). Declared as a list of
    # dict rather than a typed sub-model to match the loose ``art.get(...) or
    # []`` consumption in persistence.py.
    input_artifact_versions: list[dict[str, Any]] | None = None
    # The turn this version was produced in — review routing key (review is
    # filtered by version.turnId on the Node side). Mirrored onto the version
    # node so the provenance aggregate can return it without a store round-trip.
    turn_id: str | None = None
    # The produced artifact's CAS content hash — mirrored so the aggregate
    # returns the artifact body's addressing info (graph = directory, CAS =
    # warehouse; the blob itself stays in CAS).
    content_hash: str | None = None


class ObserveExecutionRequest(BaseModel):
    execution_id: str
    session_id: str
    turn_id: str
    tool: str
    language: str | None = None
    code_hash: str
    exit_code: int | None = None
    status: str
    started_at: str
    finished_at: str
    tool_type: str = "execution"
    # Full tool identifier mirrored onto the ToolCall's ``tool_name``
    # (the post-rename field; pre-rename nodes carried ``task_type`` only).
    # Optional: absent → the sidecar falls back to ``tool`` (the execution
    # path's tool id IS the tool name — run_shell / run_python / run_r — so
    # callers that only set ``tool`` get the same graph either way; NPU jobs
    # set both when the graph name differs from the run-tool id).
    # Declared explicitly: Pydantic v2 default extra="ignore" would silently
    # drop an undeclared field (same gotcha as parent_subagent_id).
    tool_name: str | None = None
    produced_artifacts: list[ProducedArtifact] = Field(default_factory=list)
    # Provenance addressing info mirrored onto the Code node (CAS hashes for
    # the executionLog/code/environments blocks). All None when the Node side
    # could not supply them (e.g. shell runs have no env snapshot).
    stdout_hash: str | None = None
    stderr_hash: str | None = None
    env_hash: str | None = None
    # When set, this execution ran inside a subagent: a child SubTask is built
    # (tool_type=execution) hung off the subagent's scope via contains,
    # and produces runs child→Code/Artifact. Absent in main-agent context —
    # behavior unchanged. MUST be declared explicitly (Pydantic v2 default
    # extra="ignore" would otherwise silently drop it and the child branch
    # would never run, regressing products onto a per-execution SubTask).
    parent_subagent_id: str | None = None
    # Uploaded SourceFile nodes (``{file_id}``) this Code run read — a distinct
    # top-level input channel from ``produced_artifacts[].input_artifact_versions``
    # (SourceFile has no version; endpoint key is ``file_id``). The recorder
    # infers these by scanning the code text for uploaded-file paths (same grain
    # as inferredArtifactInputs). Drives the ``SourceFile -[:input]-> Code``
    # edge in upsert_execution. MUST be declared explicitly: Pydantic v2 defaults
    # to extra="ignore", so an undeclared field is silently dropped at validation
    # — model_dump() omits it and the edge never gets built (same gotcha as
    # input_artifact_versions above). Declared as a list of dict to match the
    # loose ``ref.get(...)`` consumption in persistence._link_source_file_inputs.
    input_source_files: list[dict[str, Any]] | None = None


@app.post("/observe/execution", dependencies=[Depends(require_internal_token)])
def observe_execution(req: ObserveExecutionRequest) -> dict[str, Any]:
    driver = handle()
    log.info("observe/execution in: execution=%s session=%s tool=%s status=%s produced=%d file(s)",
             req.execution_id, req.session_id, req.tool, req.status, len(req.produced_artifacts))
    if not driver.is_reachable():
        log.warning("observe/execution skipped: Neo4j not reachable, this run will not be mirrored")
        return {"status": "degraded", "written": 0}
    try:
        upsert_execution(
            execution_id=req.execution_id,
            session_id=req.session_id,
            turn_id=req.turn_id,
            tool=req.tool,
            language=req.language,
            code_hash=req.code_hash,
            exit_code=req.exit_code,
            status=req.status,
            started_at=req.started_at,
            finished_at=req.finished_at,
            tool_type=req.tool_type,
            tool_name=req.tool_name,
            produced_artifacts=[a.model_dump() for a in req.produced_artifacts],
            stdout_hash=req.stdout_hash,
            stderr_hash=req.stderr_hash,
            env_hash=req.env_hash,
            parent_subagent_id=req.parent_subagent_id,
            input_source_files=req.input_source_files,
        )
        written = 1 + len(req.produced_artifacts)
        log.info("observe/execution done: execution=%s wrote %d node(s)", req.execution_id, written)
        return {"status": "healthy", "written": written}
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # pragma: no cover - belt-and-suspenders
        log.exception("observe/execution failed: execution=%s: %s", req.execution_id, exc)
        raise HTTPException(status_code=500, detail=f"upsert failed: {exc}")


# --- Write: observeArtifactVersion (compensating mirror) --------------------

class ObserveArtifactVersionRequest(BaseModel):
    """One Artifact version rebuilt from its authoritative store record.

    The execution mirror is fire-and-forget and only runs for versions an
    execution produced. A version created without an execution run (upload,
    MCP download, reader publish), lost to a transient mirror failure, or
    missing after a package import / backend switch has no graph node, so a
    citation of it fails forever even though ``list_artifacts`` and
    ``read_artifact`` read it from the catalog. The Node side calls this after
    registering a version and, inline, before a claim cites one.

    ``session_id`` is the version's owning Session, not the caller's.
    Idempotent: MERGE on the composite ``(artifact_id, version)``.
    """

    artifact_id: str
    version: int
    session_id: str
    project_id: str | None = None
    path: str | None = None
    logical_name: str | None = None
    media_type: str | None = None
    content_hash: str | None = None
    turn_id: str | None = None
    execution_id: str | None = None


@app.post("/observe/artifact-version", dependencies=[Depends(require_internal_token)])
def observe_artifact_version(req: ObserveArtifactVersionRequest) -> dict[str, Any]:
    driver = handle()
    log.info("observe/artifact-version in: artifact=%s v%s session=%s",
             req.artifact_id, req.version, req.session_id)
    if not driver.is_reachable():
        return {"status": "degraded", "created": False, "reason": "memory_graph_unreachable"}
    existed = _artifact_version_exists(req.artifact_id, req.version)
    upsert_artifact_version(
        artifact_id=req.artifact_id,
        version=req.version,
        session_id=req.session_id,
        project_id=req.project_id,
        path=req.path,
        logical_name=req.logical_name,
        media_type=req.media_type,
        content_hash=req.content_hash,
        turn_id=req.turn_id,
        execution_id=req.execution_id,
    )
    log.info("observe/artifact-version done: artifact=%s v%s created=%s",
             req.artifact_id, req.version, not existed)
    return {"status": "healthy", "created": not existed}


# --- Write: observeSubagent (subagent scope node mirror) ---------------------

class ObserveSubagentRequest(BaseModel):
    """A subagent's lifecycle event, mirrored into one scope SubTask node.

    Sent twice per subagent: once at start (status="running"; finishedAt/
    summary absent) and once at terminal landing (status=completed/failed/
    cancelled/timed_out). MERGE on task_id makes both calls idempotent; the
    terminal call only fills the gaps (status/finishedAt/summary), never
    overwriting the start-phase identity (objective/subagentType/created_at/
    seq). task_type is the coarse scope label (normally ``subagent``); the
    actual subagent role rides in ``subagent_type``. Products are NOT hung off
    this scope — each internal toolcall is a separate child SubTask built by
    /observe/execution or /observe/tool-call with parent_subagent_id.
    """

    subagent_id: str
    session_id: str
    turn_id: str
    objective: str
    task_type: str = "subagent"
    subagent_type: str | None = None
    created_at: str
    status: str
    finished_at: str | None = None
    summary: str | None = None


# --- Write: observeToolCall (unified tool-call ticket) --------------------
#
# A single endpoint that any search/fetch tool (literature sources, the wiki,
# database sources, web_search / web_fetch) can hit. Products carry
# ``product_type`` so the sidecar can fan them out to
# the right write path (Paper / WebPage / DbRecord). The MCP broker and the
# WebBroker both emit here; the legacy ``/observe/mcp-search`` endpoint was
# retired in the cutover (orphaned-Paper cleanup ran alongside). Field
# naming convention: ``identifier_type`` / ``source_refs`` /
# ``parent_subagent_id`` are snake_case throughout this endpoint — the TS
# client uses the same shape.

class ToolCallProduct(BaseModel):
    """One product the ToolCall produced. ``product_type`` dispatches to the
    right write path; the unused field groups are simply None.
    """

    product_type: Literal["paper", "web_page", "db_record"]
    # paper fields (Paper write path)
    link: str | None = None
    title: str | None = None
    identifier: str | None = None
    identifier_type: str | None = None
    year: str | None = None
    authors: list[str] | None = None
    abstract: str | None = None
    # ``source`` doubles as Paper.source (paper products) and DbRecord.source
    # (db_record products). The product_type decides which write path consumes it.
    source: str | None = None
    # web_page fields (WebPage write path)
    url: str | None = None
    snippet: str | None = None
    source_refs: list[str] | None = None
    # Hash of the page body as landed in the CAS data pool — the node stores
    # only this address, never the text (mirrors SourceFile.content_hash).
    # None on snippet-only products (plain searches); the upsert's ON MATCH
    # COALESCE keeps an existing hash when None arrives.
    content_hash: str | None = None


class ObserveToolCallRequest(BaseModel):
    task_id: str
    session_id: str
    turn_id: str
    tool_name: str
    tool_type: str
    source: str | None = None
    status: str = "completed"
    result_count: int = 0
    products: list[ToolCallProduct] = Field(default_factory=list)
    # When set, this tool call ran inside a subagent: a child ToolCall is built
    # hung off the subagent's scope via contains, and produces runs child→
    # product. Absent in main-agent context — behavior unchanged.
    parent_subagent_id: str | None = None


@app.post("/observe/tool-call", dependencies=[Depends(require_internal_token)])
def observe_tool_call(req: ObserveToolCallRequest) -> dict[str, Any]:
    driver = handle()
    log.info("observe/tool-call in: task_id=%s session=%s tool=%s source=%s products=%d",
             req.task_id, req.session_id, req.tool_name, req.source, len(req.products))
    if not driver.is_reachable():
        log.warning("observe/tool-call skipped: Neo4j not reachable, this tool call will not be mirrored")
        return {"status": "degraded", "written": 0}
    try:
        upsert_tool_call(
            task_id=req.task_id,
            session_id=req.session_id,
            turn_id=req.turn_id,
            tool_name=req.tool_name,
            tool_type=req.tool_type,
            source=req.source,
            status=req.status,
            result_count=req.result_count,
            products=[p.model_dump() for p in req.products],
            parent_subagent_id=req.parent_subagent_id,
        )
        written = 1 + len(req.products)
        log.info("observe/tool-call done: task_id=%s wrote %d node(s) (%d products)",
                 req.task_id, written, len(req.products))
        return {"status": "healthy", "written": written, "products": len(req.products)}
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # pragma: no cover - belt-and-suspenders
        log.exception("observe/tool-call failed: task_id=%s: %s", req.task_id, exc)
        raise HTTPException(status_code=500, detail=f"upsert failed: {exc}")


@app.post("/observe/subagent", dependencies=[Depends(require_internal_token)])
def observe_subagent(req: ObserveSubagentRequest) -> dict[str, Any]:
    driver = handle()
    log.info("observe/subagent in: subagent=%s session=%s status=%s",
             req.subagent_id, req.session_id, req.status)
    if not driver.is_reachable():
        log.warning("observe/subagent skipped: Neo4j not reachable, this subagent will not be mirrored")
        return {"status": "degraded", "written": 0}
    try:
        upsert_subagent(
            subagent_id=req.subagent_id,
            session_id=req.session_id,
            turn_id=req.turn_id,
            objective=req.objective,
            task_type=req.task_type,
            subagent_type=req.subagent_type,
            created_at=req.created_at,
            status=req.status,
            finished_at=req.finished_at,
            summary=req.summary,
        )
        log.info("observe/subagent done: subagent=%s status=%s", req.subagent_id, req.status)
        return {"status": "healthy", "written": 1}
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # pragma: no cover - belt-and-suspenders
        log.exception("observe/subagent failed: subagent=%s: %s", req.subagent_id, exc)
        raise HTTPException(status_code=500, detail=f"upsert failed: {exc}")


# --- Read: subgraph ---------------------------------------------------------

@app.get("/subgraph", dependencies=[Depends(require_internal_token)])
def read_subgraph(session_id: str = Query(...)) -> dict[str, Any]:
    log.info("subgraph in: reading graph for session=%s", session_id)
    result = get_subgraph(session_id)
    if result.get("reason"):
        log.info("subgraph out: empty for session=%s (reason=%s)", session_id, result["reason"])
    else:
        log.info("subgraph out: session=%s returned %d node(s) and %d edge(s)%s",
                 session_id, result["total"], len(result["edges"]),
                 " [truncated at 500]" if result["truncated"] else "")
    return result


@app.get("/web-pages/content-hash", dependencies=[Depends(require_internal_token)])
def read_web_page_content_hash(
    session_id: str = Query(...),
    web_page_id: str = Query(...),
) -> dict[str, Any]:
    """O(1) lookup of one WebPage's content_hash, for the API server's
    /api/sessions/<sid>/web-pages/<id>/content reverse proxy. Replaces pulling
    the whole /subgraph just to read one node's hash. ``found`` distinguishes
    a missing page from a stored search result without a body. ``reason``
    identifies a graph outage."""
    content_hash, found, reason = get_web_page_content_hash(session_id, web_page_id)
    return {"content_hash": content_hash, "found": found, "reason": reason}


# --- Read: query/* (cross-session search + chain) ----------------------------

class ByNodeTypeRequest(BaseModel):
    node_types: list[str] = Field(default_factory=list)
    session_id: str | None = None


class ByEdgeTypeRequest(BaseModel):
    edge_types: list[str] = Field(default_factory=list)
    session_id: str | None = None


class MatchRequest(BaseModel):
    query: str
    session_id: str | None = None
    # any_term = OR (default, backward-compatible, agent query_graph path);
    # all_terms = term-AND (frontend search box — typing a paper's full title
    # returns just that paper instead of the whole corpus). The two TS call
    # sites each pin a fixed value; the LLM never sees this field.
    mode: str = "any_term"


class ChainRequest(BaseModel):
    node_id: str
    session_id: str | None = None
    # Pins an Artifact source to a specific version (composite key); ignored
    # for non-Artifact labels. Absent → latest version of that artifact_id.
    version: int | None = None
    # A button-level chain key into the ``_BUTTON_CHAIN_HOPS`` table (e.g.
    # ``"viewOutput"``, ``"viewCitingArtifactForEvidence"``). Each key walks
    # exactly that button's directed short chain from the source — the
    # frontend highlights whatever edges come back, no client-side slicing.
    kind: str


class ChainExistsRequest(BaseModel):
    node_id: str
    session_id: str | None = None
    version: int | None = None
    # Button-level chain keys to check for a non-empty walk. The frontend
    # sends every button's kind for the selected node once, then hides the
    # kinds that come back ``False`` (no chain reachable) before the user
    # clicks. Same ``_BUTTON_CHAIN_HOPS`` table as the click path, so a
    # shown button is guaranteed to have a chain when opened.
    kinds: list[str]


class TraceProvenanceRequest(BaseModel):
    node_id: str
    target_label: str | None = None
    max_hops: int = 8
    session_id: str | None = None
    # Pins an Artifact start to this exact version. Absent → latest version
    # of the artifact (or the version encoded in an ``<id>#vN`` node_id).
    version: int | None = None


@app.post("/query/by-node-type", dependencies=[Depends(require_internal_token)])
def read_by_node_type(req: ByNodeTypeRequest) -> dict[str, Any]:
    invalid = [t for t in req.node_types if t not in _NODE_LABELS]
    if not req.node_types:
        _error("bad_request", 400, "node_types must be a non-empty list")
    if invalid:
        _error("bad_request", 400, f"unknown node types: {invalid}")
    log.info("by-node-type in: types=%s session=%s", req.node_types, req.session_id or "-")
    result = by_node_type(req.node_types, req.session_id)
    log.info("by-node-type out: %d hit(s)%s%s",
             result["total"],
             " [truncated at 500]" if result["truncated"] else "",
             f" (reason={result.get('reason')})" if result.get("reason") else "")
    return result


@app.post("/query/by-edge-type", dependencies=[Depends(require_internal_token)])
def read_by_edge_type(req: ByEdgeTypeRequest) -> dict[str, Any]:
    invalid = [t for t in req.edge_types if t not in _EDGE_TYPES]
    if not req.edge_types:
        _error("bad_request", 400, "edge_types must be a non-empty list")
    if invalid:
        _error("bad_request", 400, f"unknown edge types: {invalid}")
    log.info("by-edge-type in: types=%s session=%s", req.edge_types, req.session_id or "-")
    result = by_edge_type(req.edge_types, req.session_id)
    log.info("by-edge-type out: %d edge(s) / %d node(s)%s%s",
             result["total"], len(result["nodes"]),
             " [truncated at 500]" if result["truncated"] else "",
             f" (reason={result.get('reason')})" if result.get("reason") else "")
    return result


@app.post("/query/match", dependencies=[Depends(require_internal_token)])
def read_match(req: MatchRequest) -> dict[str, Any]:
    if not req.query.strip():
        _error("bad_request", 400, "query must be non-empty")
    if req.mode not in {"any_term", "all_terms"}:
        _error("bad_request", 400, "mode must be 'any_term' or 'all_terms'")
    log.info("match in: query=%s session=%s mode=%s", req.query, req.session_id or "-", req.mode)
    result = query_match(req.query, req.session_id, req.mode)
    log.info("match out: %d hit(s)%s%s",
             result["total"],
             " [truncated at 500]" if result["truncated"] else "",
             f" (reason={result.get('reason')})" if result.get("reason") else "")
    return result


@app.post("/query/chain", dependencies=[Depends(require_internal_token)])
def read_chain(req: ChainRequest) -> dict[str, Any]:
    if not req.node_id.strip():
        _error("bad_request", 400, "node_id must be non-empty")
    if req.kind not in _BUTTON_CHAIN_HOPS:
        _error("bad_request", 400, f"unknown chain kind: {req.kind}")
    log.info("chain in: node_id=%s session=%s version=%s kind=%s",
             req.node_id, req.session_id or "-", req.version, req.kind)
    result = get_chain(req.node_id, req.session_id, req.version, req.kind)
    if result.get("reason") == "node_not_found":
        _error("not_found", 404, f"node not found: {req.node_id}")
    log.info("chain out: %d node(s) / %d edge(s)%s%s",
             result["total"], len(result["edges"]),
             " [truncated at 500]" if result["truncated"] else "",
             f" (reason={result.get('reason')})" if result.get("reason") else "")
    return result


@app.post("/query/chain-exists", dependencies=[Depends(require_internal_token)])
def read_chain_exists(req: ChainExistsRequest) -> dict[str, Any]:
    """Batch existence check for a node's button chain kinds.

    Returns ``{<kind>: bool}`` for every requested kind — ``True`` when the
    button's hop walk reaches at least one node beyond the source. The
    frontend uses this to hide buttons whose chain is empty *before* the user
    clicks them. Unknown kinds are dropped (the frontend only sends known
    kinds); a missing source or unreachable driver reports all-``False``.
    """
    if not req.node_id.strip():
        _error("bad_request", 400, "node_id must be non-empty")
    if not req.kinds:
        _error("bad_request", 400, "kinds must be a non-empty list")
    unknown = [k for k in req.kinds if k not in _BUTTON_CHAIN_HOPS]
    if unknown:
        _error("bad_request", 400, f"unknown chain kinds: {unknown}")
    log.info("chain-exists in: node_id=%s session=%s kinds=%d",
             req.node_id, req.session_id or "-", len(req.kinds))
    result = chain_exists(req.node_id, req.session_id, req.version, req.kinds)
    log.info("chain-exists out: %s",
             ", ".join(f"{k}={'y' if v else 'n'}" for k, v in result.items()))
    return result


class ScopeExpansionRequest(BaseModel):
    scope_task_id: str
    session_id: str


@app.post("/query/scope-expansion", dependencies=[Depends(require_internal_token)])
def read_scope_expansion(req: ScopeExpansionRequest) -> dict[str, Any]:
    """Expand a subagent scope into its child ToolCalls + real produces/
    contains/next edges (the "click to expand a scope" payload). Returns real
    edges only — no surrogate markers; the folded view's surrogates are the
    frontend's to drop when this expansion is drawn (总方案 §2.4). Unreachable
    driver → empty + reason; unknown/non-scope scope_task_id → 404 (mirror
    read_chain).
    """
    if not req.scope_task_id.strip():
        _error("bad_request", 400, "scope_task_id must be non-empty")
    if not req.session_id.strip():
        _error("bad_request", 400, "session_id must be non-empty")
    log.info("scope-expansion in: scope=%s session=%s", req.scope_task_id, req.session_id)
    result = get_scope_expansion(req.scope_task_id, req.session_id)
    if result.get("reason") == "node_not_found":
        _error("not_found", 404, f"scope not found: {req.scope_task_id}")
    log.info("scope-expansion out: scope=%s %d node(s) / %d edge(s)%s%s",
             req.scope_task_id, result["total"], len(result["edges"]),
             " [truncated at 500]" if result["truncated"] else "",
             f" (reason={result.get('reason')})" if result.get("reason") else "")
    return result


class GroupExpansionRequest(BaseModel):
    group_id: str
    session_id: str


@app.post("/query/group-expansion", dependencies=[Depends(require_internal_token)])
def read_group_expansion(req: GroupExpansionRequest) -> dict[str, Any]:
    """Expand a folded Artifacts/Papers aggregate node into its member products
    (the "click an Artifacts/Papers aggregate to expand it" payload, 需求3).
    A folded scope with >1 product of one kind collapses into a single virtual
    ``_group:<scopeId>:<Kind>`` node in the folded view; this call unpacks it
    into the real member product nodes + one surrogate ``scope→member`` produces
    edge each. Unreachable driver → empty + reason; malformed ``group_id`` or
    absent scope → 404 (mirror read_scope_expansion).
    """
    if not req.group_id.strip():
        _error("bad_request", 400, "group_id must be non-empty")
    if not req.session_id.strip():
        _error("bad_request", 400, "session_id must be non-empty")
    log.info("group-expansion in: group=%s session=%s", req.group_id, req.session_id)
    result = get_group_expansion(req.group_id, req.session_id)
    if result.get("reason") == "node_not_found":
        _error("not_found", 404, f"group not found: {req.group_id}")
    log.info("group-expansion out: group=%s %d node(s) / %d edge(s)%s%s",
             req.group_id, result["total"], len(result["edges"]),
             " [truncated at 500]" if result["truncated"] else "",
             f" (reason={result.get('reason')})" if result.get("reason") else "")
    return result


@app.get("/query/artifact-provenance", dependencies=[Depends(require_internal_token)])
def read_artifact_provenance(
    artifact_id: str = Query(..., min_length=1),
    version: int = Query(..., ge=1),
    session_id: str | None = Query(None),
) -> dict[str, Any]:
    """Aggregate one Artifact version's derived-from dependencies via the
    ``input``/``produces`` 2-hop. Returns ``dependencies`` only (the other
    four provenance fields stay on the legacy SessionStore endpoint). Mirrors
    ``get_subgraph``'s defensive contract: an unreachable driver returns empty
    dependencies + a ``reason`` rather than erroring.
    """
    log.info("artifact-provenance in: artifact=%s v=%s session=%s", artifact_id, version, session_id or "-")
    result = get_artifact_provenance(artifact_id, version, session_id)
    log.info("artifact-provenance out: artifact=%s v=%s dependencies=%d%s",
             artifact_id, version, len(result["dependencies"]),
             f" (reason={result.get('reason')})" if result.get("reason") else "")
    return result


@app.post("/trace/provenance", dependencies=[Depends(require_internal_token)])
def trace_provenance(req: TraceProvenanceRequest) -> dict[str, Any]:
    # Validate before any Cypher runs so a bad request is a 400, not a 500.
    # target_label/max_hops bounds mirror docs/05 §3.1. Direction is fixed to
    # upstream (the walk always traces toward the origin — see get_trace).
    if not req.node_id.strip():
        _error("bad_request", 400, "node_id must be non-empty")
    target = req.target_label or "ResearchGoal"
    if target not in _NODE_LABELS:
        _error("bad_request", 400, f"unknown target label: {target}")
    if not (1 <= req.max_hops <= 32):
        _error("bad_request", 400, "max_hops must be in [1, 32]")
    if req.version is not None and req.version < 1:
        _error("bad_request", 400, "version must be >= 1")
    log.info("trace in: node_id=%s target=%s max_hops=%d session=%s version=%s",
             req.node_id, target, req.max_hops, req.session_id or "-",
             req.version if req.version is not None else "-")
    result = get_trace(
        node_id=req.node_id,
        target_label=target,
        max_hops=req.max_hops,
        session_id=req.session_id,
        version=req.version,
    )
    reason = result.get("reason")
    if reason == "conflicting_artifact_versions":
        _error(
            "bad_request",
            400,
            f"conflicting artifact versions: node_id={req.node_id}, version={req.version}",
        )
    if reason == "start_node_not_found":
        _error("not_found", 404, f"node not found: {req.node_id}")
    if reason == "artifact_version_not_found":
        _error(
            "artifact_version_not_found",
            404,
            f"artifact version not found: {req.node_id}"
            + (f" (version {req.version})" if req.version is not None else ""),
        )
    log.info("trace out: hops=%d broken=%s truncated=%s%s",
             len(result["chain"]), result["broken"], result["truncated"],
             f" (reason={result.get('reason')})" if result.get("reason") else "")
    return result


# --- Write: declare_* (LLM tools, business errors surface as 422) -----------
#
# Unlike observe_*, these are called explicitly by the LLM and must return
# a structured {code, message} 422 on business errors (source_paper_not_found /
# no_cites_target / task_not_found / evidence_not_found / artifact_not_found)
# so the LLM can react (swap the Paper, add a cite, give up). _error raises the
# HTTPException with the {code, message} envelope; the Node client's
# postJsonWithBody parses it.

def _node_exists(label: str, id_field: str, value: str, session_id: str | None = None) -> bool:
    """Cheap existence probe before a declare Cypher runs.

    When ``session_id`` is given the probe is scoped to that Session as well,
    so it asks the same question as the write that follows: declare_evidence
    matches ``(p:Paper {session_id, link})`` and a Paper mirrored in another
    Session must not let the probe pass while the write matches no row (which
    returned a phantom evidence_id without an Evidence node — review F2).
    """
    driver = handle()
    if not driver.is_reachable():
        return False
    with driver.session() as session:
        if session_id is None:
            result = session.run(
                f"MATCH (n:{label} {{{id_field}: $value}}) RETURN count(n) AS c",
                value=value,
            )
        else:
            result = session.run(
                f"MATCH (n:{label} {{{id_field}: $value, session_id: $sid}}) RETURN count(n) AS c",
                value=value, sid=session_id,
            )
        rec = result.single()
        return bool(rec and rec["c"])


def _find_webpage_for_paper(session_id: str, paper_link: str) -> str | None:
    """Return a WebPage of this session that is a page of the same arXiv paper.

    A literature lookup mirrors a Paper node, while fetching the paper's
    landing/html/pdf URL only lands a WebPage. When declare_evidence cannot
    find the Paper, a WebPage for the same paper explains the confusion (#2406).
    Only arxiv.org pages are matched (``arxiv_page_id``), so unrelated pages
    that merely live under the same host are not reported.
    """
    paper_id = arxiv_page_id(paper_link)
    if not paper_id:
        return None
    driver = handle()
    if not driver.is_reachable():
        return None
    with driver.session() as session:
        result = session.run(
            "MATCH (w:WebPage {session_id: $sid}) "
            "WHERE toLower(coalesce(w.url, '')) CONTAINS $pid "
            "OR toLower(coalesce(w.identifier, '')) CONTAINS $pid "
            "RETURN w.url AS url, w.identifier AS identifier",
            sid=session_id, pid=paper_id,
        )
        for rec in result:
            for value in (rec["url"], rec["identifier"]):
                if value and arxiv_page_id(str(value)) == paper_id:
                    return str(rec["url"] or rec["identifier"])
    return None


def _artifact_version_exists(artifact_id: str, version: int) -> bool:
    """Probe for a specific Artifact version node (composite key).

    Artifact is keyed on ``(artifact_id, version)`` — a bare artifact_id no
    longer identifies one node, so existence checks for the declare/stated_in
    paths must pin the version.
    """
    driver = handle()
    if not driver.is_reachable():
        return False
    with driver.session() as session:
        result = session.run(
            "MATCH (a:Artifact {artifact_id: $aid, version: $v}) RETURN count(a) AS c",
            aid=artifact_id, v=version,
        )
        rec = result.single()
        return bool(rec and rec["c"])


def _latest_artifact_version(artifact_id: str) -> int | None:
    """Return the highest ``version`` of an artifact, or None if absent.

    Fallback for cite/stated_in paths that were not given an explicit version
    (partial migration): pin to the latest so a missing version does not 422.
    The Node side is expected to always supply the explicit version.
    """
    driver = handle()
    if not driver.is_reachable():
        return None
    with driver.session() as session:
        result = session.run(
            "MATCH (a:Artifact {artifact_id: $aid}) "
            "RETURN max(a.version) AS v",
            aid=artifact_id,
        )
        rec = result.single()
        return rec["v"] if rec and rec["v"] is not None else None


def _get_source_file_media_type(file_id: str) -> str | None | bool:
    """Return a SourceFile node's ``media_type``, distinguishing absence.

    The declare_evidence / declare_claim cite gates (block 3) route a
    SourceFile by media_type: a PDF may be an Evidence source (extracts →
    Evidence → supports → Claim), a non-PDF data file may directly support a
    Claim (SourceFile -[:supports]-> Claim). Returns:

    - ``False`` — no SourceFile node with that file_id (the caller 422s with
      ``source_file_not_found``);
    - ``None`` — the node exists but ``media_type`` is unset. This happens for
      uploads whose extension ``inferMediaType`` doesn't know (e.g. .npy,
      .pkl). The node IS in the graph, so "not found" would mislead the LLM
      into hunting for a different file_id — callers treat unset as
      "not a PDF" (the non-PDF data-file route), never as missing;
    - a media-type string — the node's actual ``media_type``.
    """
    driver = handle()
    if not driver.is_reachable():
        return False
    with driver.session() as session:
        result = session.run(
            "MATCH (sf:SourceFile {file_id: $fid}) RETURN sf.media_type AS mt",
            fid=file_id,
        )
        rec = result.single()
    if not rec:
        return False
    return rec["mt"] if rec["mt"] is not None else None


def _await_node(label: str, id_field: str, value: str, attempts: int = 10, delay_s: float = 0.3) -> bool:
    """Poll for a node's existence with short sleeps.

    ``persist/stated_in`` can land before ``observeExecution`` mirrors the
    report Artifact (the stated_in call fires the instant the report version
    is persisted; the mirror runs after). Polling lets the stated_in edge
    attach once the report node arrives instead of 422'ing on the race.
    Returns True once present, False if still absent after the attempts.
    """
    import time
    for i in range(attempts):
        if _node_exists(label, id_field, value):
            if i:
                log.info("_await_node: %s/%s appeared after %d poll(s)", label, value, i)
            return True
        if i < attempts - 1:
            time.sleep(delay_s)
    return False


def _await_artifact_version(artifact_id: str, version: int, attempts: int = 10, delay_s: float = 0.3) -> bool:
    """Poll for a specific Artifact version node (composite key).

    ``persist/stated_in`` pins stated_in to the report's exact version; the
    report version node may not be mirrored yet (same race ``_await_node`` was
    built for), so poll on the composite ``(artifact_id, version)`` until it
    arrives.
    """
    import time
    for i in range(attempts):
        if _artifact_version_exists(artifact_id, version):
            if i:
                log.info("_await_artifact_version: %s v%s appeared after %d poll(s)",
                         artifact_id, version, i)
            return True
        if i < attempts - 1:
            time.sleep(delay_s)
    return False


def _await_artifact_versions(
    refs: list[tuple[str, int]], attempts: int = 10, delay_s: float = 0.3
) -> list[tuple[str, int]]:
    """Poll a batch of Artifact versions with one sleep per round.

    ``persist/claim`` may arrive before the mirror writes one of its cited
    versions (the same race ``_await_artifact_version`` handles for
    stated_in). Checking the whole batch each round keeps a claim that cites
    many artifacts at the stated_in bound instead of N × (attempts × delay).
    Returns the refs still absent after the attempts.
    """
    import time
    pending = list(refs)
    for i in range(attempts):
        pending = [(aid, version) for aid, version in pending
                   if not _artifact_version_exists(aid, version)]
        if not pending:
            if i:
                log.info("_await_artifact_versions: batch ready after %d poll(s)", i)
            return []
        if i < attempts - 1:
            time.sleep(delay_s)
    return pending


class DeclareEvidenceRequest(BaseModel):
    content: str
    # Source of the Evidence — exactly one of source_paper_link /
    # source_file_id / source_webpage_link. Paper branch: an existing
    # Paper's normalized link. SourceFile branch: an uploaded PDF's file_id
    # (media_type=application/pdf); non-PDF data files cannot be Evidence
    # sources (see source_file_not_pdf below). WebPage branch: an existing
    # WebPage's URL — the sidecar additionally gates on the page's
    # content_hash (its body was landed in the CAS data pool by a
    # fetch/get_page tool), rejecting search-snippet-only pages with
    # source_webpage_no_content.
    source_paper_link: str | None = None
    source_file_id: str | None = None
    source_webpage_link: str | None = None
    locator: str
    evidence_type: str
    confidence: str
    strength: str
    session_id: str


@app.post("/persist/evidence", dependencies=[Depends(require_internal_token)])
def persist_evidence(req: DeclareEvidenceRequest) -> dict[str, Any]:
    driver = handle()
    log.info("persist/evidence in: session=%s paper=%s source_file=%s webpage=%s",
             req.session_id, req.source_paper_link or "-",
             req.source_file_id or "-", req.source_webpage_link or "-")
    if not driver.is_reachable():
        return {"status": "degraded", "evidence_id": None, "reason": "memory_graph_unreachable"}
    # Source routing: exactly one of (source_paper_link, source_file_id,
    # source_webpage_link). The three are mutually exclusive — passing more
    # than one is ambiguous (which source?), passing none creates an orphan
    # Evidence with no provenance. 422 with a structured code so the LLM can
    # self-correct rather than guess.
    provided = [s for s in (req.source_paper_link, req.source_file_id,
                            req.source_webpage_link) if s]
    if not provided:
        _error(
            "no_source", 422,
            "an Evidence needs a source: pass exactly one of source_paper_link "
            "(for a Paper already in the graph), source_file_id (for an "
            "uploaded PDF), or source_webpage_link (for a WebPage already in "
            "the graph).",
            "pass source_paper_link=<paper url/doi> for a Paper, "
            "source_file_id=<file_id> for an uploaded PDF, or "
            "source_webpage_link=<page url/identifier> for a WebPage.",
        )
    if len(provided) > 1:
        _error(
            "ambiguous_source", 422,
            "pass exactly one of source_paper_link / source_file_id / "
            "source_webpage_link, not multiple.",
            "remove all but one source: source_paper_link for a Paper, "
            "source_file_id for an uploaded PDF, source_webpage_link for a "
            "WebPage — an Evidence has one source.",
        )
    source_file_id: str | None = None
    link: str | None = None
    webpage_link: str | None = None
    if req.source_file_id:
        # SourceFile-PDF branch. Gate media_type: only a PDF may be an Evidence
        # source (evidence = an argument extracted from a document). A non-PDF
        # data file (CSV/image/etc) is not extractable prose — it directly
        # supports a Claim instead, via declare_claim's cites_source_file_refs.
        media_type = _get_source_file_media_type(req.source_file_id)
        if media_type is False:
            _error(
                "source_file_not_found", 422,
                f"no SourceFile with file_id {req.source_file_id} in this session",
                "the file_id is the SourceFile node's file_id (obtain via "
                "query_graph or list_files); pass the correct file_id under "
                "source_file_id.",
            )
        if media_type != "application/pdf":
            _error(
                "source_file_not_pdf", 422,
                f"file_id {req.source_file_id} is a {media_type or 'unknown-type'} "
                "file, not a PDF — only PDF files can be Evidence sources.",
                "PDF 文件可以作为 Evidence 的来源（从文件抽取的论据）。数据文件"
                "（CSV/图片等）不能作为 Evidence 来源——请用 declare_claim 的 "
                "cites_source_file_aliases 直接支撑断言：先取该文件的 file_id（用 "
                "query_graph 或 list_files），再传 cites_source_file_aliases="
                "{\"sourcefileN\": \"<file_id>\"}。",
            )
        source_file_id = req.source_file_id
    elif req.source_webpage_link:
        # WebPage branch. WebPage has two unique keys: url (web_search)
        # or identifier (llm-wiki, whose identifier is the wiki path); the
        # probe MATCHes both the raw input and its _normalize_link form so
        # the LLM can pass either (a url variant normalizes onto the upserted
        # key; _normalize_link is URL-shaped and would mangle an opaque wiki
        # identifier like wiki/BRCA1 into an https:// URL, so the raw form is
        # the only match for identifiers). ``webpage_link`` carries the RAW
        # input downstream — declare_evidence re-normalizes for its own
        # double-form MATCH. The content gate is the dormancy rule: search
        # mirrors only a snippet, so the page's full text is not in the
        # graph — an Evidence "extracted from" it would be fabricated from a
        # summary. The gate keys on ``content_hash`` (the body lives in the
        # CAS data pool, addressed by the hash — nothing is stored on the
        # node); the semantics are unchanged: reject until a fetch/get_page
        # tool populated the body.
        webpage_link = req.source_webpage_link
        with driver.session() as sess:
            row = sess.run(
                "MATCH (w:WebPage {session_id: $sid}) "
                "WHERE w.url IN [$nlink, $raw] OR w.identifier IN [$nlink, $raw] "
                "RETURN w.content_hash AS content_hash LIMIT 1",
                sid=req.session_id, nlink=_normalize_link(req.source_webpage_link),
                raw=req.source_webpage_link).single()
        if row is None:
            _error(
                "source_webpage_not_found", 422,
                f"no WebPage with url/identifier {webpage_link} in this session",
                "the link must be the page's URL exactly as the search "
                "results returned (or the llm-wiki path); use query_graph to "
                "find the WebPage node's url, or declare Evidence from a "
                "Paper/PDF source instead.",
            )
        if not row["content_hash"]:
            _error(
                "source_webpage_no_content", 422,
                f"WebPage {webpage_link} has no retrieved full text — only a "
                "search snippet is in the graph.",
                "网页正文尚未抓取（检索只带回摘要），暂不能作为 Evidence 来源。"
                "请改用 source_paper_link（文献 Paper）或 source_file_id（已"
                "上传的 PDF）；网页证据链待页面抓取能力上线后自动可用。",
            )
    else:
        # Paper branch: validate the Paper exists before creating an orphan
        # Evidence (legacy behavior, unchanged), but say why a missing Paper
        # may still look present in the graph (#2406): a fetched arxiv html/pdf
        # page is a WebPage node, which cannot be an Evidence source. Point at
        # the literature tool that lands the Paper node instead of leaving the
        # caller with a bare "no Paper with that link".
        link = _normalize_link(req.source_paper_link or "")
        if not link or not _node_exists("Paper", "link", link, session_id=req.session_id):
            webpage = _find_webpage_for_paper(req.session_id, link) if link else None
            if webpage is not None:
                _error(
                    "source_paper_not_found", 422,
                    f"no Paper with that link in this session — found WebPage "
                    f"{webpage} for the same paper. A WebPage cannot be an "
                    "Evidence source: reading a page does not create the Paper "
                    "node that declare_evidence(source_paper_link=...) matches.",
                    "WebPage nodes cannot be Evidence sources. The paper is in "
                    "the graph only as a fetched page; fetch its literature "
                    "record first with mcp__arxiv__get_paper (or the matching "
                    "source's lookup_doi/search), then call declare_evidence "
                    "with source_paper_link set to the paper's abs URL. If you "
                    "mean the fetched page's own text, pass source_webpage_link "
                    "instead.",
                )
            _error(
                "source_paper_not_found", 422,
                f"no Paper with that link in this session: {link or 'empty link'}",
                "Paper nodes come from literature tools: retrieve the paper "
                "with mcp__arxiv__get_paper (or the matching source's "
                "lookup_doi/search) and pass the link its record carries; use "
                "query_graph to find the Paper node's link in this session, or "
                "declare Evidence from a PDF (source_file_id) or a fetched "
                "WebPage (source_webpage_link) instead.",
            )
    evidence_id = str(uuid4())
    try:
        declare_evidence(
            evidence_id=evidence_id,
            session_id=req.session_id,
            content=req.content,
            source_paper_link=link,
            locator=req.locator,
            evidence_type=req.evidence_type,
            confidence=req.confidence,
            strength=req.strength,
            source_file_id=source_file_id,
            source_webpage_link=webpage_link,
        )
        log.info("persist/evidence done: evidence=%s session=%s paper=%s source_file=%s webpage=%s",
                 evidence_id, req.session_id, link or "-",
                 source_file_id or "-", webpage_link or "-")
        return {"status": "ok", "evidence_id": evidence_id}
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # pragma: no cover - belt-and-suspenders
        log.exception("persist/evidence failed: session=%s: %s", req.session_id, exc)
        raise HTTPException(status_code=500, detail=f"declare_evidence failed: {exc}")


class ArtifactVersionMirror(BaseModel):
    """The store record of one cited Artifact version, sent with a claim.

    ``artifact_id`` + ``version`` are the graph's composite key; the rest is
    what ``upsert_artifact_version`` needs to rebuild a node the mirror missed.
    ``session_id`` is the version's owning Session (the citing report may live
    in another Session of the same project), so the chip card reads the node
    where it exists. Carrying the record inline makes the repair atomic with
    the claim: there is no window between a separate reconcile call and the
    ``supports`` edge.
    """

    artifact_id: str
    version: int
    session_id: str
    project_id: str | None = None
    path: str | None = None
    logical_name: str | None = None
    media_type: str | None = None
    content_hash: str | None = None
    turn_id: str | None = None
    execution_id: str | None = None


class DeclareClaimRequest(BaseModel):
    content: str
    claim_type: str
    confidence: str
    locator: str
    # alias → evidence_id, e.g. {"evidence1": "<uuid>"}; the alias is what the LLM
    # writes into the report body, the evidence_id resolves it to an Evidence
    # node. The cited Evidence must already exist (declare_evidence first).
    # This is the ONLY way to cite an Evidence — there is no separate
    # node-id list; an evidence_id not placed here is not cited and renders
    # no chip.
    cites_evidence_aliases: dict[str, str] = Field(default_factory=dict)
    # alias → artifact_id, e.g. {"artifact1": "<artifact_id>"}; the alias is what the
    # LLM writes into the report body, the artifact_id resolves it to an
    # Artifact this session's code produced. Used for code-execution findings
    # that have no source paper (so declare_evidence does not apply).
    cites_artifact_aliases: dict[str, str] = Field(default_factory=dict)
    # alias → version, e.g. {"artifact1": 1}; pins each cited artifact alias to the
    # EXACT version the LLM declared against (Artifact is keyed on the composite
    # (artifact_id, version), so the version is required to hit the right node —
    # a bare artifact_id is ambiguous across versions). Keys align with
    # ``cites_artifact_aliases``. Filled in by the Node side (the LLM never sees
    # versions — the declare callback looks them up from the store).
    cites_artifact_versions: dict[str, int] = Field(default_factory=dict)
    # alias → the cited version's authoritative store record. The Node side
    # fills this alongside cites_artifact_versions; the sidecar repairs a
    # missing Artifact node from it before building the supports edge (the
    # catalog is authoritative, the graph is a mirror that can lag or miss a
    # version entirely). Metadata-less callers still get the bounded
    # mirror-delay poll below. Keys align with cites_artifact_aliases.
    cites_artifact_metadata: dict[str, ArtifactVersionMirror] = Field(default_factory=dict)
    # alias → file_id, e.g. {"sourcefile1": "<file_id>"}; the alias is what the
    # LLM writes into the report body, the file_id resolves it to an uploaded
    # non-PDF SourceFile (CSV/image/etc) that directly supports the claim
    # (SourceFile -[:supports]-> Claim). PDFs are NOT allowed here — a PDF must
    # go via declare_evidence (extracts → Evidence) and be cited as Evidence
    # via cites_evidence_aliases. SourceFile has no version (unlike Artifact), so
    # there is no cites_source_file_versions companion.
    cites_source_file_aliases: dict[str, str] = Field(default_factory=dict)
    # alias → "<source>:<identifier>", e.g. {"dbrecord1": "uniprot:P38398"};
    # the alias is what the LLM writes into the report body, the value resolves
    # to a DbRecord this session retrieved via db_search (uniprot/pdb/chembl/...)
    # that directly supports the claim (DbRecord -[:supports]-> Claim, mirroring
    # the Artifact path). The value's source prefix routes to the composite key
    # (session_id, source, identifier); a bare identifier is accepted only when
    # unambiguous within the session (0 or >1 hits → 422 db_record_not_found;
    # >1 asks the LLM to re-pass "source:identifier"). DbRecord has no version,
    # so there is no cites_dbrecord_versions companion.
    cites_dbrecord_aliases: dict[str, str] = Field(default_factory=dict)
    # The report Artifact this claim is stated in; builds stated_in (Claim→Artifact).
    artifact_id: str | None = None
    # The report Artifact's version; pins the stated_in edge to the report's
    # specific version (same composite-key rationale as cites_artifact_versions).
    # The report version is only known once the report version lands, so
    # stated_in via ``artifact_id``+``artifact_version`` here is best-effort
    # (declare runs in an earlier turn than the report write); the
    # ``persist/stated_in`` route re-links with the authoritative version once
    # the report lands.
    artifact_version: int | None = None
    session_id: str


def _build_chip_map(
    *,
    cited_targets: list[dict[str, Any]],
    evidence_alias_map: dict[str, str],
    artifact_alias_map: dict[str, str],
    source_file_alias_map: dict[str, str],
    dbrecord_alias_map: dict[str, str],
) -> dict[str, dict[str, Any]]:
    """Assemble the chip_map: alias → {kind, id, label} so the frontend can turn
    the LLM's prose aliases ([ev1] / [a1]) into clickable chips.

    Each entry also carries the cited node's own ``session_id``. A report may
    cite a node created in another Session of the same project (gather once,
    cite in a later Session); the citation card reads the node from the Session
    that owns it, so the owning Session — not the declaring one — travels with
    the chip. Artifact chips are the exception: ``[artifactN]`` opens the
    artifact dialog, which resolves a project-scoped Artifact through the
    Session it is handed, so pinning an owning Session there would only make the
    artifact unreadable once that Session is deleted.

    There is NO fallback to a node id when an alias is missing: an
    evidence/artifact not placed in the alias maps is not cited and renders no
    chip (the 422s in the request path catch the common caller bugs; a missing
    alias is a prompt/schema concern, not a runtime one).
    """
    chip_map: dict[str, dict[str, Any]] = {}

    def entry(kind: str, node_id: str, alias: str, target: dict[str, Any],
              version: int | None = None, owning_session: bool = True) -> dict[str, Any]:
        chip: dict[str, Any] = {"kind": kind, "id": node_id, "label": alias}
        if owning_session and target.get("session_id"):
            chip["session_id"] = target["session_id"]
        if version is not None:
            chip["version"] = version
        return chip

    evidence_by_id = {t.get("evidence_id"): t for t in cited_targets if t.get("evidence_id")}
    for alias, eid in evidence_alias_map.items():
        if eid in evidence_by_id:
            chip_map[alias] = entry("evidence", eid, alias, evidence_by_id[eid])
    # artifact chip: id stays the bare artifact_id (the frontend's
    # handleChipClick still resolves logicalName from it via listArtifacts),
    # but ``version`` is carried alongside so opening the chip selects the
    # exact version the claim cited (not the latest, which would drift).
    artifact_by_id = {t.get("artifact_id"): t for t in cited_targets if t.get("artifact_id")}
    for alias, aid in artifact_alias_map.items():
        target = artifact_by_id.get(aid)
        if target:
            chip_map[alias] = entry("artifact", aid, alias, target, target.get("version"),
                                    owning_session=False)
    # sourcefile chip: id is the SourceFile's file_id (the SourceFile node's
    # identity in the frontend is its file_id — _node_identity keys SourceFile
    # on file_id — so a chip click matches node.id === reference.id directly,
    # like the Evidence path). SourceFile has no version, so unlike the
    # artifact chip nothing is carried alongside.
    file_by_id = {t.get("file_id"): t for t in cited_targets if t.get("file_id")}
    for alias, fid in source_file_alias_map.items():
        if fid in file_by_id:
            chip_map[alias] = entry("sourcefile", fid, alias, file_by_id[fid])
    # dbrecord chip: id is the bare identifier (DbRecord's node identity in
    # the frontend is its identifier — _ID_FIELDS["DbRecord"] — so a chip click
    # matches node.id === reference.id directly, like the Evidence/SourceFile
    # paths). DbRecord has no version, so unlike the artifact chip nothing is
    # carried alongside. Evidence/Artifact/SourceFile targets carry no
    # ``identifier`` field, so the identifier-only index never collides.
    dbrecord_by_identifier = {t.get("identifier"): t for t in cited_targets
                              if t.get("identifier")}
    for alias, value in dbrecord_alias_map.items():
        identifier = value.split(":", 1)[1] if ":" in value else value
        if identifier in dbrecord_by_identifier:
            chip_map[alias] = entry("dbrecord", identifier, alias,
                                    dbrecord_by_identifier[identifier])
    return chip_map


@app.post("/persist/claim", dependencies=[Depends(require_internal_token)])
def persist_claim(req: DeclareClaimRequest) -> dict[str, Any]:
    driver = handle()
    log.info("persist/claim in: session=%s ev_aliases=%d art_aliases=%d sf_aliases=%d db_aliases=%d artifact=%s",
             req.session_id,
             len(req.cites_evidence_aliases),
             len(req.cites_artifact_aliases),
             len(req.cites_source_file_aliases),
             len(req.cites_dbrecord_aliases),
             req.artifact_id or "-")
    # Business validation that needs no graph: a claim must cite something.
    # This surfaces to the LLM even when the graph is down (it's a logic error,
    # not an availability one), so it runs before the degraded branch. A Claim
    # no longer cites a Paper directly — to cite a paper the LLM declares an
    # Evidence extracted from it and cites the Evidence here. cites_evidence_
    # aliases / cites_artifact_aliases / cites_source_file_aliases are the ONLY
    # cite fields; there is no separate node-id list anymore.
    if not (req.cites_evidence_aliases or req.cites_artifact_aliases
            or req.cites_source_file_aliases or req.cites_dbrecord_aliases):
        _error(
            "no_cites_target", 422,
            "at least one cite is required — pass cites_evidence_aliases, "
            "cites_artifact_aliases, cites_source_file_aliases, or "
            "cites_dbrecord_aliases",
            "pass cites_evidence_aliases={\"evN\": \"<evidence_id>\"} for evidence, "
            "cites_artifact_aliases={\"aN\": \"<artifact_id>\"} for a produced artifact, "
            "cites_source_file_aliases={\"sourcefileN\": \"<file_id>\"} for an "
            "uploaded non-PDF data file, or "
            "cites_dbrecord_aliases={\"dbN\": \"<source>:<identifier>\"} for a "
            "database record retrieved via db_search.",
        )
    if not driver.is_reachable():
        return {"status": "degraded", "claim_id": None, "chip_map": {}, "reason": "memory_graph_unreachable"}
    # evidence alias → evidence_id; the cited Evidence must already exist
    # (declare_evidence ran in an earlier turn). An evidence_id that does not
    # resolve to an Evidence node is a caller bug — surface it as a 422 with an
    # actionable instruction instead of silently dropping the cite (which would
    # leave the [evN] token in the body with no matching chip).
    evidence_alias_map: dict[str, str] = {}
    cites_node_ids: list[str] = []
    for alias, eid in (req.cites_evidence_aliases or {}).items():
        if not eid:
            continue
        if not _node_exists("Evidence", "evidence_id", eid):
            _error(
                "evidence_not_found", 422,
                f"evidence_id {eid} is not declared in this session",
                f"re-call declare_evidence for the source paper, then re-call "
                f"declare_claim with the returned evidence_id under alias {alias}.",
            )
        evidence_alias_map[alias] = eid
        cites_node_ids.append(eid)
    # artifact alias → artifact_id + version; the cite is pinned to the exact
    # version the LLM declared against via a dedicated ``cites_artifact_refs``
    # batch (a bare artifact_id is ambiguous across versions, so it does NOT
    # ride cites_node_ids — which match Evidence only — anymore).
    #
    # The cited version may be absent from the graph even though it exists in
    # the Project catalog: the execution mirror is fire-and-forget and skips
    # versions with no execution run, and a package import or a backend switch
    # can leave the catalog ahead of the graph. The catalog is authoritative,
    # so when the Node side sends the version record we rebuild the node
    # before the supports edge is built — an absent node must not become a
    # dangling edge. Metadata-less callers keep the bounded mirror-delay poll.
    artifact_alias_map: dict[str, str] = {}
    cites_artifact_refs: list[dict[str, Any]] = []
    artifact_cites: list[tuple[str, str, int | None]] = []
    metadata_by_alias = req.cites_artifact_metadata or {}
    for alias, aid in (req.cites_artifact_aliases or {}).items():
        if not aid:
            continue
        meta = metadata_by_alias.get(alias)
        # The Node side fills cites_artifact_versions[alias] = <version>; a
        # missing version falls back to the latest so a partial migration does
        # not 422 — but the Node side is expected to always supply it.
        version = (req.cites_artifact_versions or {}).get(alias)
        if version is None and meta is not None and meta.artifact_id == aid:
            version = meta.version
        if version is None:
            version = _latest_artifact_version(aid)
        if (meta is not None and meta.artifact_id == aid and version == meta.version
                and not _artifact_version_exists(aid, version)):
            if upsert_artifact_version(**meta.model_dump()):
                log.info("persist/claim: reconciled Artifact %s v%s from the store",
                         aid, version)
        artifact_cites.append((alias, aid, version))
    # A still-missing node may be a mirror still in flight. Poll the batch once
    # (one sleep covers every alias) rather than per alias; metadata already
    # repaired the catalog-backed case above.
    pending = [(aid, version) for _, aid, version in artifact_cites
               if version is not None and not _artifact_version_exists(aid, version)]
    missing = set(_await_artifact_versions(pending)) if pending else set()
    for alias, aid, version in artifact_cites:
        if version is None or (aid, version) in missing:
            if version is None:
                message = f"artifact {aid} has no version in the scientific memory graph"
            elif (alias in metadata_by_alias
                  and metadata_by_alias[alias].artifact_id == aid
                  and metadata_by_alias[alias].version == version):
                message = (
                    f"artifact {aid} version {version} exists in the Project catalog "
                    f"but has not been mirrored into the scientific memory graph"
                )
            else:
                message = (
                    f"artifact {aid} version {version} is not in the scientific memory "
                    f"graph; no catalog record was supplied for it"
                )
            _error(
                "artifact_version_not_mirrored", 422, message,
                "re-call declare_claim shortly; if it still fails, omit this "
                "citation and tell the user which [alias] could not be linked. "
                "Do not call list_artifacts to resolve it: that reads the "
                "Project catalog, not the graph, so it cannot tell you whether "
                "the mirror has landed.",
            )
        artifact_alias_map[alias] = aid
        cites_artifact_refs.append({"artifact_id": aid, "version": version})
    # source_file alias → file_id; the cited SourceFile must already exist
    # (block 1's upsert_source_file wrote it at upload time). Gate media_type:
    # only a NON-PDF data file may directly support a Claim — a PDF must go via
    # declare_evidence (extracts → Evidence → supports → Claim) so its
    # arguments are recorded as Evidence first. file_id passes straight through
    # (SourceFile has no version, so there is no version-resolution step like
    # the artifact path's splitArtifactVersionSuffix).
    source_file_alias_map: dict[str, str] = {}
    cites_source_file_refs: list[dict[str, Any]] = []
    for alias, fid in (req.cites_source_file_aliases or {}).items():
        if not fid:
            continue
        media_type = _get_source_file_media_type(fid)
        if media_type is False:
            _error(
                "source_file_not_found", 422,
                f"no SourceFile with file_id {fid} in this session",
                f"the file_id is the SourceFile node's file_id (obtain via "
                f"query_graph or list_files); pass the correct file_id under "
                f"alias {alias} in cites_source_file_aliases.",
            )
        if media_type == "application/pdf":
            _error(
                "source_file_is_pdf", 422,
                f"file_id {fid} is a PDF — a PDF cannot directly support a Claim.",
                "PDF 文件应先经 declare_evidence 抽取证据，再用返回的 "
                "evidence_id 通过 cites_evidence_aliases 引用，不能直接支撑 Claim。"
                "请先调用 declare_evidence(source_file_id=该文件) 抽取 Evidence，"
                "再用返回的 evidence_id 通过 declare_claim 的 "
                "cites_evidence_aliases 引用。",
            )
        source_file_alias_map[alias] = fid
        cites_source_file_refs.append({"file_id": fid})
    # dbrecord alias → "<source>:<identifier>"; the cited DbRecord must already
    # exist (a db_search mirrored it at search time). The value's source prefix
    # routes to the composite key (session_id, source, identifier); a bare
    # identifier is resolved within the session and accepted only when
    # unambiguous (0 or >1 hits both 422 — >1 tells the LLM to re-pass
    # "source:identifier"). DbRecord has no version, so this loop is closer to
    # the sourcefile loop than to the artifact (version-resolved) one.
    dbrecord_alias_map: dict[str, str] = {}
    cites_db_record_refs: list[dict[str, Any]] = []
    for alias, value in (req.cites_dbrecord_aliases or {}).items():
        if not value:
            continue
        # Split on the first ":" only — values like "uniprot:P38398" carry a
        # source prefix; bare identifiers fall through to the session-wide
        # uniqueness probe.
        if ":" in value:
            source, identifier = value.split(":", 1)
        else:
            source, identifier = None, value
        with driver.session() as sess:
            if source:
                rec = sess.run(
                    "MATCH (d:DbRecord {session_id: $sid, source: $src, identifier: $id}) "
                    "RETURN count(d) AS c",
                    sid=req.session_id, src=source, id=identifier,
                ).single()
                hits = rec["c"]
            else:
                # Iterate the result (both the HTTP adapter's _HttpResult and
                # the Bolt Result are iterable) — _HttpResult has no .data().
                rows = [rec["src"] for rec in sess.run(
                    "MATCH (d:DbRecord {session_id: $sid, identifier: $id}) "
                    "RETURN d.source AS src",
                    sid=req.session_id, id=identifier,
                )]
                hits = len(rows)
                source = rows[0] if hits == 1 else None
        if hits != 1:
            _error(
                "db_record_not_found", 422,
                f"no DbRecord for {value} in this session" if hits == 0
                else f"identifier {identifier} matches {hits} DbRecords from different sources",
                "pass the value as \"<source>:<identifier>\" — source is the db "
                "source id from the search results (e.g. \"uniprot:P38398\"); "
                "use query_graph to find the record's source and identifier.",
            )
        dbrecord_alias_map[alias] = value
        cites_db_record_refs.append({"source": source, "identifier": identifier})
    # De-dup so a ref that appears under multiple aliases is matched once.
    cites_node_ids = list(dict.fromkeys(cites_node_ids))
    seen_refs: set[tuple[str, int]] = set()
    cites_artifact_refs = [r for r in cites_artifact_refs
                           if (r["artifact_id"], r["version"]) not in seen_refs
                           and not seen_refs.add((r["artifact_id"], r["version"]))]
    seen_sf: set[str] = set()
    cites_source_file_refs = [r for r in cites_source_file_refs
                              if r["file_id"] not in seen_sf
                              and not seen_sf.add(r["file_id"])]
    # De-dup DbRecord refs on the composite (source, identifier) — one DbRecord
    # node per (source, identifier) within a session, so the same record cited
    # under multiple aliases merges to one MERGE target. chip_map still emits
    # one entry per alias (the LLM wrote that many [dbrecordN] tokens).
    seen_db: set[tuple[str, str]] = set()
    cites_db_record_refs = [r for r in cites_db_record_refs
                            if (r["source"], r["identifier"]) not in seen_db
                            and not seen_db.add((r["source"], r["identifier"]))]
    # NOTE: the report Artifact (stated_in target) is keyed on (artifact_id,
    # version) too, but it is NOT existence-checked here. declare_claim runs
    # in an EARLIER turn than the report write, so the report version node
    # has not been mirrored yet — 422'ing would reject every legitimate
    # declare. declare_claim's stated_in subquery uses a FOREACH guard that
    # is a no-op when the Artifact is absent, and persist/stated_in re-links
    # the stated_in edge authoritatively once the report version lands.
    claim_id = str(uuid4())
    content_hash = hashlib.sha256(req.content.encode("utf-8")).hexdigest()
    try:
        cited_targets = declare_claim(
            claim_id=claim_id,
            session_id=req.session_id,
            content=req.content,
            claim_type=req.claim_type,
            confidence=req.confidence,
            locator=req.locator,
            content_hash=content_hash,
            cites_node_ids=cites_node_ids,
            cites_artifact_refs=cites_artifact_refs,
            cites_source_file_refs=cites_source_file_refs,
            cites_db_record_refs=cites_db_record_refs,
            artifact_id=req.artifact_id,
            artifact_version=req.artifact_version,
        )
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # pragma: no cover - belt-and-suspenders
        log.exception("persist/claim failed: session=%s: %s", req.session_id, exc)
        raise HTTPException(status_code=500, detail=f"declare_claim failed: {exc}")

    chip_map = _build_chip_map(
        cited_targets=cited_targets,
        evidence_alias_map=evidence_alias_map,
        artifact_alias_map=artifact_alias_map,
        source_file_alias_map=source_file_alias_map,
        dbrecord_alias_map=dbrecord_alias_map,
    )
    log.info("persist/claim done: claim=%s session=%s chip_map=%d cited=%d",
             claim_id, req.session_id, len(chip_map), len(cited_targets))
    return {"status": "ok", "claim_id": claim_id, "chip_map": chip_map,
            "cited_targets": cited_targets}


class LinkClaimsRequest(BaseModel):
    artifact_id: str
    # The report Artifact's version — pins the stated_in edge to the report's
    # specific version (composite key). Required: the report version is known
    # when this fires (the report version has just landed — this call is the
    # drain step after recordGeneratedFiles).
    artifact_version: int
    claim_ids: list[str] = Field(default_factory=list)
    session_id: str


@app.post("/persist/stated_in", dependencies=[Depends(require_internal_token)])
def persist_stated_in(req: LinkClaimsRequest) -> dict[str, Any]:
    driver = handle()
    log.info("persist/stated_in in: session=%s artifact=%s v%s claims=%d",
             req.session_id, req.artifact_id, req.artifact_version, len(req.claim_ids))
    if not driver.is_reachable():
        return {"status": "degraded", "linked": 0, "reason": "memory_graph_unreachable"}
    # The report Artifact version may not be mirrored yet — observeExecution
    # runs AFTER recordGeneratedFiles, which fires this stated_in call the
    # instant the report version lands. Retry briefly (on the composite key)
    # so the stated_in edge attaches once the report version node arrives,
    # instead of 422'ing on a race.
    artifact_ready = _await_artifact_version(req.artifact_id, req.artifact_version)
    if not artifact_ready:
        _error("artifact_not_found", 422, "Artifact version not found")
    for cid in req.claim_ids:
        if not _node_exists("Claim", "claim_id", cid):
            _error("claim_not_found", 422, f"Claim {cid} not found")
    try:
        linked = link_claims_to_report(
            artifact_id=req.artifact_id,
            artifact_version=req.artifact_version,
            claim_ids=req.claim_ids,
        )
        log.info("persist/stated_in done: artifact=%s v%s claims=%d linked=%d",
                 req.artifact_id, req.artifact_version, len(req.claim_ids), linked)
        return {"status": "ok", "artifact_id": req.artifact_id, "linked": linked}
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # pragma: no cover - belt-and-suspenders
        log.exception("persist/stated_in failed: session=%s: %s", req.session_id, exc)
        raise HTTPException(status_code=500, detail=f"link_claims_to_report failed: {exc}")


# --- Cleanup: session/project deletion mirrors ------------------------------
#
# Called by the Node API's deleteSession / deleteProject handlers AFTER the
# store deletion has committed. Mirrors the observe_* contract: never throws
# into the caller — a degraded/unreachable graph returns {status:"degraded"}
# so the HTTP deletion response is unaffected (the store op already
# succeeded, the graph is a mirror).

class CleanupSessionRequest(BaseModel):
    session_id: str


@app.post("/cleanup/session", dependencies=[Depends(require_internal_token)])
def cleanup_session(req: CleanupSessionRequest) -> dict[str, Any]:
    driver = handle()
    log.info("cleanup/session in: session=%s", req.session_id)
    if not driver.is_reachable():
        log.warning("cleanup/session skipped: Neo4j not reachable, orphan nodes will remain")
        return {"status": "degraded", "reason": "memory_graph_unreachable", "marked": 0, "deleted": 0}
    try:
        result = delete_session_graph(session_id=req.session_id)
        log.info("cleanup/session done: session=%s marked=%d deleted=%d",
                 req.session_id, result.get("marked"), result.get("deleted"))
        return result
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # pragma: no cover - belt-and-suspenders
        log.exception("cleanup/session failed: session=%s: %s", req.session_id, exc)
        raise HTTPException(status_code=500, detail=f"cleanup failed: {exc}")


class CleanupProjectRequest(BaseModel):
    project_id: str
    session_ids: list[str] = Field(default_factory=list)


class ReprojectArtifactsRequest(BaseModel):
    project_id: str
    artifact_ids: list[str] = Field(default_factory=list)


@app.post("/move/artifacts", dependencies=[Depends(require_internal_token)])
def move_artifacts(req: ReprojectArtifactsRequest) -> dict[str, Any]:
    driver = handle()
    log.info("move/artifacts in: project=%s artifacts=%d", req.project_id, len(req.artifact_ids))
    if not driver.is_reachable():
        log.warning("move/artifacts skipped: graph unreachable (project=%s)", req.project_id)
        return {"status": "degraded", "reason": "memory_graph_unreachable", "updated": 0}
    try:
        result = reproject_artifacts_graph(artifact_ids=req.artifact_ids, project_id=req.project_id)
        log.info("move/artifacts done: project=%s updated=%s", req.project_id, result.get("updated"))
        return result
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # pragma: no cover - belt-and-suspenders
        log.exception("move/artifacts failed: project=%s: %s", req.project_id, exc)
        raise HTTPException(status_code=500, detail=f"move artifacts failed: {exc}")


# --- Delete: one explicitly named record ------------------------------------
#
# A person removing one Evidence from the desktop's citation card, not a
# session/project teardown. The whitelist lives in persistence so the Cypher
# label/field are constants; a type outside it is refused before any write.

class DeleteNodeRequest(BaseModel):
    node_type: str
    node_id: str
    session_id: str | None = None


@app.post("/delete/node", dependencies=[Depends(require_internal_token)])
def delete_node(req: DeleteNodeRequest) -> dict[str, Any]:
    if req.node_type not in DELETABLE_NODE_TYPE_KEYS:
        _error("node_type_not_deletable", 400, f"node type is not deletable: {req.node_type}")
    if not req.node_id.strip():
        _error("bad_request", 400, "node_id must be non-empty")
    if req.session_id is not None and not req.session_id.strip():
        _error("bad_request", 400, "session_id must be non-empty")
    driver = handle()
    log.info("delete/node in: type=%s id=%s session=%s",
             req.node_type, req.node_id, req.session_id or "-")
    if not driver.is_reachable():
        log.warning("delete/node skipped: Neo4j not reachable (type=%s id=%s)", req.node_type, req.node_id)
        return {"status": "degraded", "reason": "memory_graph_unreachable", "deleted": 0}
    try:
        result = delete_node_graph(
            node_type=req.node_type,
            node_id=req.node_id,
            session_id=req.session_id,
        )
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # pragma: no cover - belt-and-suspenders
        log.exception("delete/node failed: type=%s id=%s: %s", req.node_type, req.node_id, exc)
        raise HTTPException(status_code=500, detail=f"delete failed: {exc}")
    if result.get("status") == "not_found":
        _error("node_not_found", 404, f"{req.node_type} node not found: {req.node_id}")
    if result.get("status") == "rejected":
        _error("node_type_not_deletable", 400, f"node type is not deletable: {req.node_type}")
    log.info("delete/node done: type=%s id=%s deleted=%s",
             req.node_type, req.node_id, result.get("deleted"))
    return result


@app.post("/cleanup/project", dependencies=[Depends(require_internal_token)])
def cleanup_project(req: CleanupProjectRequest) -> dict[str, Any]:
    driver = handle()
    log.info("cleanup/project in: project=%s sessions=%d", req.project_id, len(req.session_ids))
    if not driver.is_reachable():
        log.warning("cleanup/project skipped: Neo4j not reachable, orphan nodes will remain")
        return {"status": "degraded", "reason": "memory_graph_unreachable", "deleted": 0}
    try:
        result = delete_project_graph(project_id=req.project_id, session_ids=req.session_ids)
        log.info("cleanup/project done: project=%s deleted=%d", req.project_id, result.get("deleted"))
        return result
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # pragma: no cover - belt-and-suspenders
        log.exception("cleanup/project failed: project=%s: %s", req.project_id, exc)
        raise HTTPException(status_code=500, detail=f"cleanup failed: {exc}")


# --- Write: observeSessionFirstMessage (ResearchGoal fallback) ----------------

class ObserveSessionFirstMessageRequest(BaseModel):
    session_id: str
    goal_id: str
    core_objective: str
    domain: str | None = None
    topic_scope: list[str] = Field(default_factory=list)
    created_at: str


@app.post("/observe/session-first-message", dependencies=[Depends(require_internal_token)])
def observe_session_first_message(req: ObserveSessionFirstMessageRequest) -> dict[str, Any]:
    driver = handle()
    log.info("observe/session-first-message in: session=%s goal=%s domain=%s",
             req.session_id, req.goal_id, req.domain or "<empty>")
    if not driver.is_reachable():
        log.warning("observe/session-first-message skipped: Neo4j not reachable, this goal will not be mirrored")
        return {"status": "degraded", "written": 0}
    try:
        upsert_session_first_message(
            session_id=req.session_id,
            goal_id=req.goal_id,
            core_objective=req.core_objective,
            domain=req.domain,
            topic_scope=req.topic_scope,
            created_at=req.created_at,
        )
        log.info("observe/session-first-message done: session=%s goal=%s", req.session_id, req.goal_id)
        return {"status": "healthy", "written": 1}
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # pragma: no cover - belt-and-suspenders
        log.exception("observe/session-first-message failed: session=%s goal=%s: %s",
                      req.session_id, req.goal_id, exc)
        raise HTTPException(status_code=500, detail=f"upsert failed: {exc}")


# --- Write: observeUploadFile (SourceFile + feeds) ---------------------------

class ObserveUploadFileRequest(BaseModel):
    session_id: str
    file_id: str
    name: str
    path: str
    media_type: str | None = None
    size: int | None = None
    content_hash: str | None = None
    created_at: str


@app.post("/observe/upload-file", dependencies=[Depends(require_internal_token)])
def observe_upload_file(req: ObserveUploadFileRequest) -> dict[str, Any]:
    driver = handle()
    log.info("observe/upload-file in: session=%s file=%s name=%s",
             req.session_id, req.file_id, req.name)
    if not driver.is_reachable():
        log.warning("observe/upload-file skipped: Neo4j not reachable, this file will not be mirrored")
        return {"status": "degraded", "written": 0}
    try:
        upsert_source_file(
            file_id=req.file_id,
            session_id=req.session_id,
            name=req.name,
            path=req.path,
            media_type=req.media_type,
            size=req.size,
            content_hash=req.content_hash,
            created_at=req.created_at,
        )
        log.info("observe/upload-file done: session=%s file=%s", req.session_id, req.file_id)
        return {"status": "healthy", "written": 1}
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # pragma: no cover - belt-and-suspenders
        log.exception("observe/upload-file failed: session=%s file=%s: %s",
                      req.session_id, req.file_id, exc)
        raise HTTPException(status_code=500, detail=f"upsert failed: {exc}")


# --- Password push ----------------------------------------------------------

class Neo4jPasswordRequest(BaseModel):
    """Plaintext Neo4j password pushed by the Node control API over loopback.

    The API reads the password from env (MVP: fixed deploy-time value) and
    posts it here so the plaintext never lives in this process's env.
    """

    password: str | None
    #: Optional HTTP URI / user override from System Settings. Either may be
    #: ``None`` to keep the current value; the API sends both when the user
    #: edits the connection fields.
    http_uri: str | None = None
    user: str | None = None


class BackendRequest(BaseModel):
    """Which store backs the memory graph, pushed by the Node control API."""

    backend: Literal["local", "neo4j"]


class SearchProgressRequest(BaseModel):
    """One batch of a search's events.

    Batched rather than one call per event: a search emits four to six events
    per expansion, and a request each would be hundreds of round trips for a run
    that takes minutes. The producer assigns ``sequence``; anything at or below
    the stored watermark is dropped, so a reconnecting producer replaying its
    buffer is a no-op.
    """

    search_id: str
    session_id: str
    records: list[dict[str, Any]]
    #: The SubTask that owns this search. Sent with the batch that starts it so
    #: the `searches` binding lands without a second call.
    task_id: str | None = None


class SearchGraphRequest(BaseModel):
    search_id: str
    max_nodes: int | None = None


def _finished_at(records: list[dict[str, Any]]) -> str | None:
    """The timestamp of this batch's terminal event, when it carried one."""
    for record in records:
        if (record.get("event") or {}).get("type") == "search_finished":
            return record.get("createdAt")
    return None


class SearchArtifactsRequest(BaseModel):
    search_id: str
    session_id: str
    artifacts: list[dict[str, Any]] = Field(default_factory=list)


@app.post("/observe/search-artifacts", dependencies=[Depends(require_internal_token)])
def observe_search_artifacts(req: SearchArtifactsRequest) -> dict[str, Any]:
    if not req.artifacts:
        return {"linked": 0}
    try:
        return link_search_artifacts(
            search_id=req.search_id, session_id=req.session_id, artifacts=req.artifacts,
        )
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # noqa: BLE001
        log.warning("search artifacts failed: %s", exc)
        return {"linked": 0, "reason": str(exc)[:200]}


@app.post("/observe/search-progress", dependencies=[Depends(require_internal_token)])
def observe_search_progress(req: SearchProgressRequest) -> dict[str, Any]:
    if not req.records:
        return {"applied": 0, "skipped": 0}
    try:
        result = upsert_search_progress(
            search_id=req.search_id, session_id=req.session_id, records=req.records,
        )
        if req.task_id:
            # The terminal event is what stamps `finished_at` and puts the search
            # into the session's temporal chain.
            finished = _finished_at(req.records)
            bind_subtask(
                search_id=req.search_id,
                task_id=req.task_id,
                session_id=req.session_id,
                status="completed" if finished else "running",
                finished_at=finished,
            )
        return result
    except CypherBudgetExceeded:
        raise
    except Exception as exc:  # noqa: BLE001
        # Degrade rather than fail: the graph is a projection of the control
        # plane's event log, so a write that does not land can be replayed later
        # and must never surface as an error on the run.
        log.exception("search progress failed: search=%s: %s", req.search_id, exc)
        return {"applied": 0, "reason": "memory_graph_write_failed", "skipped": len(req.records)}


@app.post("/query/search-graph", dependencies=[Depends(require_internal_token)])
def read_search_graph(req: SearchGraphRequest) -> dict[str, Any]:
    limit = req.max_nodes if req.max_nodes and req.max_nodes > 0 else None
    result = get_search_graph(req.search_id) if limit is None else get_search_graph(req.search_id, limit)
    if result.get("reason") == "search_not_found":
        _error("search_not_found", 404, f"no search graph for {req.search_id}")
    return result


@app.post("/internal/backend", dependencies=[Depends(require_internal_token)])
def set_backend(req: BackendRequest) -> dict[str, str]:
    driver = handle()
    driver.set_backend(req.backend)
    log.info("backend in: %s", req.backend)
    return health()


@app.post("/internal/neo4j-password", dependencies=[Depends(require_internal_token)])
def set_neo4j_password(req: Neo4jPasswordRequest) -> dict[str, str]:
    driver = handle()
    if req.http_uri is not None or req.user is not None:
        log.info("neo4j-password in: reconfiguring connection (http=%s, user=%s)",
                  "changed" if req.http_uri is not None else "same",
                  "changed" if req.user is not None else "same")
        driver.configure(req.http_uri, req.user)
    log.info("neo4j-password in: %s", "setting password" if req.password is not None else "clearing password")
    driver.set_password(req.password)
    reachable = driver.is_reachable()
    if req.password is not None and reachable:
        ensure_schema()
    status = "healthy" if reachable else "degraded"
    log.info("neo4j-password done: Neo4j %s, memory graph %s",
             "reachable" if reachable else "unreachable", status)
    return {"status": status}


def main() -> None:
    import uvicorn

    host = os.environ.get("SCIENCE_AGENT_MEMORY_GRAPH_HOST", "127.0.0.1")
    port = int(os.environ.get("SCIENCE_AGENT_MEMORY_GRAPH_PORT", "17674"))
    log.info("memory-graph service starting on %s:%s", host, port)
    uvicorn.run(app, host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()
