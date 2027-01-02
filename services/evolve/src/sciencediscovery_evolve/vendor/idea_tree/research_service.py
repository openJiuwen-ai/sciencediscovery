"""HTTP lifecycle for autonomous research; use one ASGI worker."""
import asyncio
import copy
import json
import os
import shutil
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, model_validator

from ...auth import require_internal_token
from ...logging_config import get_logger
from .research import IdeaTreeEngine, ResearchStore, node, now
from .prompts import DEFAULTS, CRITERIA
from .templates import INTENSITIES, TEMPLATES, apply_intensity, snapshot

log = get_logger('idea_research')


class Settings(BaseModel):
    templateId: str = 'scientific-hypothesis-general/v1'
    explorationIntensity: str = 'standard'
    maxRounds: int = Field(default=3, ge=1, le=100)
    candidatesPerRound: int = Field(default=3, ge=1, le=20)
    maxSearchRounds: int = Field(default=10, ge=1, le=10000)
    maxNodes: int = Field(default=100, ge=2, le=10000)
    maxDepth: int = Field(default=5, ge=1, le=20)
    maxActiveDirections: int = Field(default=3, ge=1, le=20)
    pruneMinAssessments: int = Field(default=3, ge=1, le=100)
    pruneScoreGap: float = Field(default=2.5, ge=0, le=9)
    maxTokens: int | None = Field(default=None, ge=1)
    designSystemPrompt: str | None = Field(default=None, max_length=24000)
    aggregatorSystemPrompt: str | None = Field(default=None, max_length=24000)
    propagateInsightSystemPrompt: str | None = Field(default=None, max_length=24000)
    assessorActivity: dict = Field(default_factory=dict)
    assessorStability: dict = Field(default_factory=dict)
    assessorSustainability: dict = Field(default_factory=dict)
    scoreDirection: str = 'maximize'

    @model_validator(mode='after')
    def weights(self):
        if self.templateId not in TEMPLATES or self.explorationIntensity not in INTENSITIES:
            raise ValueError('Unknown research template or exploration intensity')
        weights = [c.get('weight', w) for c, w in zip([self.assessorActivity, self.assessorStability, self.assessorSustainability], [.35, .35, .30])]
        if any(isinstance(w, bool) or not isinstance(w, (float, int)) or not 0 <= w <= 1 for w in weights) or abs(sum(weights) - 1) > 1e-6:
            raise ValueError('Assessment weights must sum to 1')
        for cfg in [self.assessorActivity, self.assessorStability, self.assessorSustainability]:
            for key in ['systemPrompt', 'scoringCriteria']:
                if key in cfg and (not isinstance(cfg[key], str) or len(cfg[key]) > 24000):
                    raise ValueError(f'Invalid {key}')
        return self


class Command(BaseModel):
    projectId: str
    sessionId: str
    operation: str
    researchId: str = ''
    objective: str = Field(default='', max_length=16000)
    materials: str = Field(default='', max_length=32000)
    settings: Settings = Field(default_factory=Settings)
    modelId: str = ''
    llm: dict = Field(default_factory=dict)
    # A research restored from an importable package: the `research` part of a
    # `get` answer plus its tree. Only `operation='import'` reads it.
    snapshot: dict = Field(default_factory=dict)
    # A package needs the supplied materials, which the ordinary tree view hides.
    # Opt-in per read so list/frames/live clients keep their small answer.
    includeMaterials: bool = False


router = APIRouter(prefix='/idea-tree/research', dependencies=[Depends(require_internal_token)])
_store = None
_cleanup_tasks: set[asyncio.Task] = set()
_running: dict[str, tuple[IdeaTreeEngine, asyncio.Task]] = {}


def store():
    global _store
    if _store is None:
        _store = ResearchStore(Path(os.environ.get('SCIENCE_AGENT_DATA_DIR', '.sciencediscovery-data')) / 'idea-research')
    return _store


RESTART_REASON = 'Service restarted; continue manually'
ACTIVE_STATUSES = ('running', 'pausing')


def state_for(project, session, identifier):
    """The research as it is; a read, never a recovery step.

    `list`, `get` and `events` (once per streamed frame) all call this, and a
    read of an archived, read-only Session reaches it too, so it must not
    write. A research a previous process left `running` is settled once at boot
    by `reconcile_orphaned_researches()`, not by whichever request reads first.
    """
    active = _running.get(identifier)
    if active:
        s = active[0].state
        if s['projectId'] != project or s['sessionId'] != session:
            raise HTTPException(404, 'Research not found')
        return s
    return store().read(project, session, identifier)


def settle_after_restart(state):
    """The restart verdict for one research, its activities closed.

    A stop the user requested while the run was in flight is persisted as
    `pendingStop`, because the engine that would have settled it died with the
    process. That request outranks the crash verdict (#1464): `end` restores the
    research as `ended`, so continuing it stays refused, and `pause` as the
    `paused` the user asked for. Without the mark a `running`/`pausing` record
    is an interrupted run, which is also how records written before the mark
    existed are read.
    """
    pending = state.pop('pendingStop', None)
    if pending == 'end':
        state.update(status='ended', reason='Ended by user')
    elif pending == 'pause':
        state.update(status='paused', reason='Paused by user')
    else:
        state.update(status='interrupted', reason=RESTART_REASON)
    for activity in state.get('activities', []):
        if activity.get('status') == 'running':
            activity.update(status='stopped', finishedAt=now(), error='Service restarted')


def reconcile_orphaned_researches():
    """Settle researches a previous process left running; called once at startup.

    The engine lives in this process, so a `running`/`pausing` research found
    on disk cannot still be driven: it is a restart orphan. The transition has
    to happen at the restart itself instead of on a read, because reads happen
    per streamed frame and for archived Sessions, where persisting a status
    turns an observation into an irreversible write. Returns how many were
    settled, so the caller can log a count and tests can assert on it.
    """
    root = store().root
    if not root.is_dir():
        return 0
    settled = 0
    for path in sorted(root.glob('*/*/*.json')):
        project, session, identifier = path.parts[-3], path.parts[-2], path.stem
        # Never settle a research this process is driving, even if this pass is
        # invoked again: it is not an orphan.
        if identifier in _running:
            continue
        try:
            s = store().read(project, session, identifier)
        except (OSError, ValueError) as error:
            log.warning('restart reconciliation skipped unreadable research %s/%s/%s: %s',
                        project, session, identifier, error)
            continue
        if s.get('status') not in ACTIVE_STATUSES:
            continue
        settle_after_restart(s)
        try:
            store().save(s)
        except (OSError, ValueError) as error:
            log.warning('restart reconciliation could not save research %s/%s/%s: %s',
                        project, session, identifier, error)
            continue
        settled += 1
    if settled:
        log.info('settled %d research(es) interrupted by a service restart', settled)
    return settled


OBJECTIVE_LIMIT = 16000
MATERIALS_LIMIT = 32000


def backfill_research_summaries():
    """Create list projections for documents saved before they existed.

    This is a boot-time migration, not a read side effect: `list` stays
    read-only, and after this pass a legacy research no longer costs a full
    document parse on every 5 s poll. Returns how many projections were written.
    """
    root = store().root
    if not root.is_dir():
        return 0
    written = 0
    for path in sorted(root.glob('*/*/*.json')):
        project, session, identifier = path.parts[-3], path.parts[-2], path.stem
        if store().summary_is_current(project, session, identifier):
            continue
        try:
            store().write_summary(store().read(project, session, identifier))
        except Exception as error:  # noqa: BLE001 - one damaged file must not stop the rest
            log.warning('could not backfill research summary %s/%s/%s: %s',
                        project, session, identifier, error)
            continue
        written += 1
    if written:
        log.info('created %d research summary projection(s)', written)
    return written


def research_view(s, include_materials=False):
    """The research's own state, without the tree (and without the tree's revision).

    `materials` is the supplied source text the engine feeds into ideate,
    aggregate and propagate. It is hidden from the ordinary view because it can
    be long, but an exported package needs it: without it a restored or continued
    research would silently lose the input it was created with. The opt-in has no
    silent length filter — a record that predates the create bound must reach the
    importer's explicit rejection, not disappear on the way out.
    """
    view = {k: copy.deepcopy(v) for k, v in s.items() if k not in ['nodes', 'materials', 'revision']}
    # A queued stop is settled within one poll of the in-flight model call, so
    # clients can state the bound instead of only reporting "Pausing" (#1625).
    view['stopPollMs'] = int(IdeaTreeEngine.STOP_POLL_SECONDS * 1000)
    if include_materials:
        materials = s.get('materials')
        if isinstance(materials, str):
            view['materials'] = materials
    return view


def view(s, include_materials=False):
    """A command's answer: the research and the whole tree, heavy fields included."""
    engine = IdeaTreeEngine(s, store(), {})
    return dict(research=research_view(s, include_materials), graph=engine.graph())


# Statuses an imported research may keep. A package can be written while the
# source research is still running, but a restored record must never claim a run
# this process is not driving: `running`/`pausing` become `interrupted`.
IMPORT_READY_STATUSES = ('paused', 'interrupted', 'completed', 'ended', 'budget_exhausted')
IMPORT_RUNNING_REASON = 'Imported research snapshot; the source run was not resumed'


def imported_node(raw):
    """One carried tree node, validated and repaired to the shape the engine reads.

    A package is untrusted input. The node keeps every field the source had —
    status, score, assessments (`stages`), insights — except the derived `result`
    string, which is a serialisation of `stages` and would only duplicate it in
    the restored record. Defaults come from `node()` so a package written by an
    older or newer exporter still yields a tree the engine can read.
    """
    if not isinstance(raw, dict) or not isinstance(raw.get('id'), str) or not raw['id']:
        raise ValueError('Invalid research node')
    parent = raw.get('parentId')
    if parent is not None and not isinstance(parent, str):
        raise ValueError('Invalid research node parent')
    hypothesis = raw.get('hypothesis')
    kind = raw.get('kind')
    depth = raw.get('depth')
    if not isinstance(hypothesis, str) or not isinstance(kind, str):
        raise ValueError('Invalid research node content')
    if isinstance(depth, bool) or not isinstance(depth, int) or depth < 0:
        raise ValueError('Invalid research node depth')
    if 'status' in raw and not isinstance(raw['status'], str):
        raise ValueError('Invalid research node status')
    if 'score' in raw and raw['score'] is not None and (isinstance(raw['score'], bool) or not isinstance(raw['score'], (int, float))):
        raise ValueError('Invalid research node score')
    restored = node(raw['id'], parent, hypothesis, kind, depth)
    for key, value in raw.items():
        if key == 'result':
            continue
        if key in ('stages',) and not isinstance(value, dict):
            continue
        if key in ('insightRecords', 'subagentIds') and not isinstance(value, list):
            continue
        # The carried child list is a cache of parentId, not authority. It is
        # derived from the validated parent links in imported_state so a package
        # cannot claim a tree the engine's traversals would cycle or strand on.
        if key == 'childrenIds':
            continue
        restored[key] = copy.deepcopy(value)
    return restored


def imported_state(project, session, snapshot):
    """Build the record an imported research is stored as, without starting it.

    The API has already remapped the project, Session and research identifiers;
    this function is the engine-side guard that the carried tree is well formed
    and the write goes through `ResearchStore` instead of the API touching the
    engine's data directory. Imported snapshots are observations: a `running`
    source becomes `interrupted`, and a requested-but-unfinished stop is dropped.
    """
    if not isinstance(snapshot, dict):
        raise ValueError('Research snapshot is required')
    research = snapshot.get('research')
    graph = snapshot.get('graph')
    if not isinstance(research, dict) or not isinstance(graph, dict):
        raise ValueError('Invalid research snapshot')
    identifier = research.get('id')
    if not isinstance(identifier, str) or not identifier:
        raise ValueError('Invalid research id')
    nodes = graph.get('nodes')
    if not isinstance(nodes, list) or not nodes:
        raise ValueError('Invalid research tree')
    restored_nodes = [imported_node(raw) for raw in nodes]
    identifiers = [item['id'] for item in restored_nodes]
    if len(set(identifiers)) != len(identifiers):
        raise ValueError('Duplicate research node')
    roots = [item for item in restored_nodes if item['parentId'] is None]
    if len(roots) != 1:
        raise ValueError('Invalid research tree root')
    by_id = {item['id']: item for item in restored_nodes}
    children = {identifier: [] for identifier in identifiers}
    for item in restored_nodes:
        parent = item['parentId']
        if parent is None:
            continue
        if parent == item['id'] or parent not in by_id:
            raise ValueError('Invalid research tree parent')
        children[parent].append(item['id'])
    # Every node is reachable from the single root exactly once. Because every
    # non-root has one parent, this rejects cycles, self-parents and nodes
    # disconnected behind another root; the children lists are then rebuilt from
    # the same authoritative parent links.
    reachable = 0
    pending = [roots[0]['id']]
    seen = set()
    while pending:
        node_id = pending.pop()
        if node_id in seen:
            raise ValueError('Invalid research tree reachability')
        seen.add(node_id)
        reachable += 1
        pending.extend(children[node_id])
    if reachable != len(restored_nodes):
        raise ValueError('Invalid research tree reachability')
    for item in restored_nodes:
        item['childrenIds'] = children[item['id']]
    if not isinstance(research.get('settings'), dict):
        raise ValueError('Invalid research settings')
    objective = research.get('objective')
    if not isinstance(objective, str):
        raise ValueError('Invalid research objective')
    if len(objective) > OBJECTIVE_LIMIT:
        raise ValueError(f'Research objective exceeds {OBJECTIVE_LIMIT} characters')
    materials = research.get('materials', '')
    if materials is None:
        materials = ''
    if not isinstance(materials, str):
        raise ValueError('Invalid research materials')
    if len(materials) > MATERIALS_LIMIT:
        raise ValueError(f'Research materials exceed {MATERIALS_LIMIT} characters')
    source_status = research.get('status')
    status = source_status if source_status in IMPORT_READY_STATUSES else 'interrupted'
    reason = research.get('reason') if status == source_status else IMPORT_RUNNING_REASON
    state = copy.deepcopy(research)
    state.update(id=identifier, projectId=project, sessionId=session, status=status,
                 reason=reason if isinstance(reason, str) else None, nodes=restored_nodes,
                 materials=materials)
    state['settings'] = Settings(**{**Settings().model_dump(), **research['settings']}).model_dump()
    state.pop('revision', None)
    state.pop('pendingStop', None)
    state.setdefault('createdAt', now())
    state.setdefault('phase', 'complete')
    state.setdefault('round', 0)
    state.setdefault('batch', [])
    state.setdefault('batchCompleted', 0)
    state.setdefault('tokens', 0)
    state.setdefault('usageKnown', True)
    state.setdefault('currentNodeId', None)
    state.setdefault('modelId', '')
    if not isinstance(state.get('activities'), list):
        state['activities'] = []
    for activity in state['activities']:
        if isinstance(activity, dict) and activity.get('status') == 'running':
            activity.update(status='stopped', finishedAt=now(),
                            error='Imported research snapshot; the source run was not resumed')
    if identifier in _running:
        raise HTTPException(409, 'Research is already running')
    if store().path(project, session, identifier).exists():
        raise HTTPException(409, 'Research already exists')
    store().save(state)
    return view(state)


def start(s, llm):
    if not llm.get('url') or not llm.get('token'):
        raise ValueError('Model access is required')
    if s['id'] in _running:
        raise HTTPException(409, 'Research is already running')
    if any(e.state['sessionId'] == s['sessionId'] for e, _ in _running.values()):
        raise HTTPException(409, 'This session already has running research')
    engine = IdeaTreeEngine(s, store(), llm)
    # Keep the previous failure reason instead of clearing it here: an interrupted
    # research resumed with nothing left to do runs no stage that could replace the
    # reason, and the persisted document must keep reporting why it failed (#1617).
    s.update(status='running')
    store().save(s)
    async def drive():
        try:
            await engine.run()
        finally:
            _running.pop(s['id'], None)
    task = asyncio.create_task(drive())
    _running[s['id']] = (engine, task)


@router.post('/command')
async def command(c: Command):
    try:
        store().path(c.projectId, c.sessionId, 'validate')
        if c.operation == 'delete':
            active = [(e, t) for e, t in _running.values() if e.state['projectId'] == c.projectId and e.state['sessionId'] == c.sessionId]
            for engine, _ in active:
                engine.stop_action = 'end'
            async def remove_after_stop():
                await asyncio.gather(*(t for _, t in active), return_exceptions=True)
                directory = store().path(c.projectId, c.sessionId, 'unused').parent
                if directory.exists():
                    shutil.rmtree(directory)
            task = asyncio.create_task(remove_after_stop())
            _cleanup_tasks.add(task)
            task.add_done_callback(_cleanup_tasks.discard)
            return dict(deleted=True)
        if c.operation == 'defaults':
            return dict(prompts=DEFAULTS, criteria=CRITERIA)
        if c.operation == 'revisions':
            # `active` is decided by the live run registry, not by a persisted
            # status: a settled orphan was reconciled at boot, and an active
            # research's own checkpoint saves must not move the export revision.
            items = store().revisions(c.projectId, c.sessionId)
            for item in items:
                item['active'] = item['id'] in _running
            return dict(items=items)
        if c.operation == 'import':
            return imported_state(c.projectId, c.sessionId, c.snapshot)
        if c.operation == 'list':
            # The desktop re-lists every few seconds while a research is live. Read
            # only the persisted projections (or the in-memory state of a research
            # this process is driving): the list must not parse every full document
            # or rebuild every graph. An explicit `get` above still does both.
            items = []
            for saved in store().list(c.projectId, c.sessionId):
                active = _running.get(saved['id'])
                if active:
                    state = active[0].state
                    if state['projectId'] != c.projectId or state['sessionId'] != c.sessionId:
                        raise HTTPException(404, 'Research not found')
                else:
                    state = saved
                items.append(dict(research=research_view(state)))
            return dict(items=items)
        if c.operation == 'create':
            if not c.objective.strip():
                raise ValueError('Research objective is required')
            if any(e.state['sessionId'] == c.sessionId for e, _ in _running.values()):
                raise HTTPException(409, 'This session already has running research')
            s = dict(id=c.researchId or 'research-' + uuid.uuid4().hex, projectId=c.projectId, sessionId=c.sessionId,
                     objective=c.objective, materials=c.materials, settings=apply_intensity(c.settings.model_dump(), c.settings.explorationIntensity), template=snapshot(c.settings.templateId), modelId=c.modelId,
                     status='paused', phase='ideate', round=0, batch=[], batchCompleted=0, tokens=0, usageKnown=True,
                     reason=None, currentNodeId=None, createdAt=now(), updatedAt=now(), nodes=[node('ROOT', None, c.objective, 'direction', 0)])
            if store().path(c.projectId, c.sessionId, s['id']).exists():
                raise HTTPException(409, 'Research already exists')
            start(s, c.llm)
            return view(s)
        s = state_for(c.projectId, c.sessionId, c.researchId)
        if c.operation == 'get':
            return view(s, c.includeMaterials)
        if c.operation == 'continue':
            if s['status'] == 'budget_exhausted':
                raise HTTPException(409, 'Research exhausted its token budget; increase the token limit and start a new research')
            if s['status'] in ['completed', 'ended']:
                raise HTTPException(409, 'Research has ended; create a new research')
            if not s['batch'] and s['round'] >= s['settings']['maxRounds']:
                # A resume would run no stage: the round budget is spent and nothing is
                # pending, so accepting it can only report a success the research did
                # not earn (#1617). Say so instead of starting a no-op run.
                raise HTTPException(409, f'Research has spent its round budget ({s["round"]} of {s["settings"]["maxRounds"]} rounds) with no pending batch; start a new research')
            start(s, c.llm)
        elif c.operation in ['pause', 'end']:
            # A spent budget is terminal: pause/end must not resurrect it as a resumable
            # user pause or as an ended research.
            if s['status'] in ['completed', 'ended', 'budget_exhausted']:
                return view(s)
            active = _running.get(s['id'])
            if active:
                active[0].stop_action = c.operation
                # The engine still owns the settle, so the runtime status stays
                # `pausing` and the SSE stream keeps running. Persisting the request
                # is what lets a restart before that settle report the user's own
                # verdict instead of folding it into `interrupted` (#1464).
                s['pendingStop'] = c.operation
                s['status'] = 'pausing'
            else:
                s.pop('pendingStop', None)
                s.update(status='ended' if c.operation == 'end' else 'paused', reason='Ended by user' if c.operation == 'end' else 'Paused by user')
            store().save(s)
        else:
            raise ValueError('Unknown research operation')
        return view(s)
    except FileNotFoundError as error:
        raise HTTPException(404, 'Research not found') from error
    except ValueError as error:
        raise HTTPException(400, str(error)) from error


@router.post('/events')
async def events(c: Command):
    try:
        state_for(c.projectId, c.sessionId, c.researchId)
    except FileNotFoundError as error:
        raise HTTPException(404, 'Research not found') from error
    queue = asyncio.Queue(maxsize=1)
    listeners = store().listeners.setdefault(c.researchId, set())
    listeners.add(queue)

    async def stream():
        # Per-stream cursor: a listener that attaches mid-research starts from the
        # whole (compact) tree, and every later frame carries only what changed since
        # the frame before it. Two listeners therefore keep independent cursors.
        cursor = None
        try:
            while True:
                s = state_for(c.projectId, c.sessionId, c.researchId)
                research = research_view(s)
                graph, cursor = IdeaTreeEngine(s, store(), {}).graph_frame(cursor)
                yield 'data: ' + json.dumps(dict(research=research, graph=graph), ensure_ascii=False) + '\n\n'
                # The frame just sent decides whether this stream is done: the engine
                # mutates its state in place, so re-reading `s` here could see a status
                # the client has not been told about and close on a running frame.
                if research['status'] not in ['running', 'pausing']:
                    return
                try:
                    await asyncio.wait_for(queue.get(), timeout=15)
                except asyncio.TimeoutError:
                    yield ': keepalive\n\n'
        finally:
            listeners.discard(queue)
            if not listeners:
                store().listeners.pop(c.researchId, None)

    return StreamingResponse(stream(), media_type='text/event-stream')
