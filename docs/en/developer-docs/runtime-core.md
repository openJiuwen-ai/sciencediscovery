# Runtime Core boundaries

This page describes the `@sciencediscovery/runtime-core` kernel contracts. The in-process native executor that once wired this kernel to the API has been removed; JiuwenSwarm and Hyperbot run their own agent loops. The shared product control plane is described in [Runtime architecture](architecture.md).

`@sciencediscovery/runtime-core` is the stable, domain-neutral execution kernel.
It owns the Agent Loop state machine and only the invariants common to every
agent execution:

- assemble context, invoke a model, execute requested tools, and repeat;
- execute tool calls from one model turn concurrently while committing their
  results in the original call order;
- maintain canonical history and assistant/tool-call pairing;
- observe cancellation, represent independent external waits, enforce a
  caller-supplied model-turn bound, and emit one terminal result.

The runtime depends on four ports and has no product package dependencies.
`RuntimeBuilder` is its typed registration surface; it rejects incomplete
composition and freezes a run's port registry before execution:

- `ContextAssembler` produces the authoritative history and opaque model input;
- `ModelClient` performs one normalized model turn;
- `ToolDispatcher` applies tool policy and returns a canonical history message;
- `RunEventSink` projects neutral lifecycle events to logs, SSE, or metrics.

`services/api/src/bootstrap/runtime.ts` is the composition root; no production
executor is wired to it now that the native executor is gone. The policies it
kept outside Runtime Core (prompt construction, history compaction, model
transport, the tool registry, permission gates, provenance hooks and SSE
events) live in the two real backends. A
subagent is dispatched through the existing `task` tool, so the core does not
define a separate agent-dispatch path.

The dependency direction is:

```text
apps -> services/api -> capability adapters -> packages/runtime-core
```

Capability code may implement Runtime Core ports. Runtime Core must never
import HTTP/SSE, provider clients, tools, MCP, permissions, artifacts,
provenance, specialists, or other ScienceDiscovery domain packages.

Current capability ownership:

- `packages/context`: history compaction, scoped `ContextContributor`
  contracts, the stable `DefaultContextAssembler`, and the optional
  `DynamicContextAssembler`. In `shadow`/`dynamic` mode, Node performs
  contributor admission, deterministic prompt rendering, invocation-local
  message composition, run-scoped durable tool-state projection, model-aware
  atomic history-window selection, and final validation.
  Canonical history and the governed tool set remain authoritative. The
  default `dynamic` mode sends the natively assembled model input; `legacy`
  and `shadow` remain explicit debugging/regression paths;
- `packages/model`: `ProviderModelClient`, provider-neutral model types,
  normalized streaming transport, proxy, timeout, and retry policy;
- `packages/tools`: frozen tool registry, deferred discovery, remote-content
  sanitization, error normalization, and loop policy;
- `packages/workspace`: workspace paths and workspace tool implementations;
- `packages/orchestration`: AgentRun profiles, lifecycle contracts, and
  subagent configuration;
- `packages/governance`: permission epochs, matching/authorization policy,
  and the independent permission-decision queue;
- `packages/provenance`: provenance recording, review policy,
  citation/computation review, Agent-initiated review checkpoints, and review
  logging;
- `packages/artifact-manager`: Artifact classification/registration, governed
  download state, and Artifact-facing MCP tool bindings;
- `packages/data-source`: MCP/Web brokers, provider clients, caches, outbound
  proxy resolution, source catalogs, and Web tool bindings;
- `packages/executor`: scientific/remote execution clients and reproducible
  environment metadata;
- `packages/memory`: Memory Graph client, observation sink, and operational
  logging adapter;
- `packages/specialist`: built-in specialist definitions and subagent
  lifecycle transitions.

`services/api/src/bootstrap/platform.ts` selects concrete storage, MCP,
network, model, review, and execution adapters for these packages. The HTTP
server consumes that assembled service set and translates HTTP/SSE requests;
it does not own domain construction. `SessionStore`, the MCP Node process
client, HTTP/SSE translation, and the small Reviewer-to-AgentRun bridge remain
service adapters. Capability packages depend on narrow ports rather than on
`SessionStore` or another service implementation.

Dynamic context modes, Contributor boundaries, budgets, and full-input trace
export are documented in [Dynamic context assembly](context-assembly.md).

Review behavior remains explicit: Artifact registration never dispatches a
review automatically. The main Agent invokes `review_checkpoint`, and the
result returns through the ordinary Tool Result/SSE path. Runtime Core and the
Artifact manager do not contain a Review outbox or implicit Review coordinator.

The former private `packages/agent-runtime` aggregate has been removed after
all repository imports were migrated to their owning capability package; no
compatibility service locator or duplicate runtime remains.

Permissions, provenance, artifacts, data sources, and specialists remain
domain services/adapters and enter execution only through registered tools or
events. They are not allowed to add control branches to Runtime Core.

`pnpm architecture:check` enforces the direction: packages cannot import
`services`/`apps`, production services cannot use the compatibility facade,
Runtime Core cannot use non-relative imports, and domain sources already moved
to packages cannot be recreated under `services/api`.
