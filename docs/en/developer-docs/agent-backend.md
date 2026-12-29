# Agent backend

The Agent backend runs the model loop for a Session Run. Only two backends exist:

| Backend | Implementation | Selection |
| --- | --- | --- |
| JiuwenSwarm | `services/api/src/agent-run/jiuwenswarm-agent.ts` + `services/adapter/` | `SCIENCE_AGENT_EXECUTOR=jiuwenswarm` |
| Hyperbot | `services/api/src/agent-run/hyperbot-agent.ts` + `hyperbot-model-gateway.ts` | `SCIENCE_AGENT_EXECUTOR=hyperbot` |

The in-process **native executor** (`services/api/src/native-agent/`) was removed.
`SCIENCE_AGENT_EXECUTOR=native` fails with
`SCIENCE_AGENT_EXECUTOR=native has been removed; SCIENCE_AGENT_EXECUTOR must be jiuwenswarm or hyperbot`.
An unset `SCIENCE_AGENT_EXECUTOR` selects Hyperbot, the product's default. Without its
connection settings the API still starts and creating a run fails with
`hyperbot-unconfigured` ("Hyperbot needs its connection settings: ...").
No backend silently falls back to another, and the `--no-jiuwenswarm` launcher flag is rejected.

See [Agent backends](../reference/agent-backends.md) for setup and behaviour of the two
backends, [Runtime architecture](architecture.md) and [Control plane](control-plane.md) for
the executor seam and the control plane.

## Executor seam and shared helpers

`createAgentRun()` (`services/api/src/agent-run/create-agent-run.ts`) is the executor seam:
every main/subagent run reaches it and it asks `configuredAgentExecutor()` for the backend
factory (`jiuwenswarm` or `hyperbot`). Helpers shared by both backends and their tests live in
`services/api/src/agent-run/agent-runtime.ts`:

- `AgentRuntimeOptions` / `AgentRuntimeHandle` — the options and handle shape of a backend factory;
- `createToolRegistry`, `startPluginScope`, `buildTools` — the product tool registry and plugin scope;
- `composeSystemPrompt`, `formatRunContract` — the product prompt and run-contract text;
- `modelEndpointFor` — resolves the model endpoint passed to the backend;
- `DEFAULT_AGENT_IDLE_TIMEOUT_MS` / `DEFAULT_AGENT_TURN_TIMEOUT_MS` and `configuredMaxParallelToolCalls`.

Versioning records (`AgentVersionRecorder`, `jsonValue`, `agentHeadName`,
`harnessBuildDigest` and the snapshot/record types) live in
`services/api/src/agent-run/versioning.ts`. They freeze the authorities that influenced a
trajectory (plan, resources, tool policy, budget, external version refs) without duplicating
Session persistence. The prompt manifest and provenance record which records belong to a run.

## Model transport

Both backends route model requests through product semantics: provider/protocol variants,
thinking controls and sampling fields, proxy policy, usage accounting, provider-specific
assistant history, abort, and timeout. JiuwenSwarm model traffic returns through the adapter
per-run LLM proxy into the ScienceDiscovery model gateway; Hyperbot uses its model gateway
(`services/api/src/agent-run/hyperbot-model-gateway.ts`).

The OpenAI-chat streamed sender (`streamOpenAiTurn`, `packages/model/src/client.ts`) recovers
a 400 naming a thinking or sampling field by stripping the named field and retrying once.
The other streamed senders do not recover yet. Non-streaming callers decide for themselves
through `rejectedRequestFields` / `carriedRequestFields`.

Every streamed model request emits one `[model-sse-summary]` JSON line with request IDs,
endpoint, model alias, status, retries, timings, transport and SSE record counts, parse
errors, `finish_reason`, truncation, whether text or tool calls were assembled, and whether
reasoning was streamed. It never contains prompts, response text, tool arguments, request
headers or credentials. A completed task turn with no non-whitespace text and no tool call is
an error, not a final answer (classes `reasoning_only` / `empty_completion`); both backends
replay such a turn up to `MAX_EMPTY_TURN_RETRIES` (2) times through `EmptyTurnReplay` in
`packages/model`. Housekeeping and compaction calls are not replayed; a terminal truncated
turn fails the run rather than reporting it `completed`.

For a controlled relay/direct comparison, use
`node scripts/model-endpoint-compare.mjs --model <alias> --a-base-url … --b-base-url … --prompt-file …`.

## Tool dispatch, deadlines and history

- Model tool calls go through the product tool registry and the product permission/provenance
  paths; results enter history in call order.
- Deadlines cover a total run deadline, a no-progress idle timeout, cancellation, and external
  waits (permission / subagent work) through `beginExternalWait()`.
- Run events and cancel/timeout flow through each backend's own cancel path (JiuwenSwarm
  adapter / Hyperbot host).

## Tests

Start with:

```bash
pnpm --filter @sciencediscovery/api test
```

Key tests: `agent-run/create-agent-run.test.ts`, `agent-run/jiuwenswarm-agent.test.ts`,
`agent-run/hyperbot-agent.test.ts`, `agent-run/jiuwenswarm-model-gateway.test.ts`.

## Retired architecture

Do not reintroduce:

- the in-process native executor or a `createNativeAgent` factory;
- silent fallback to another executor when a backend is unavailable;
- `--no-jiuwenswarm` or `SCIENCE_AGENT_EXECUTOR=native`;
- the Python gateway as the main Agent loop, or deer-flow as the current Agent runtime;
- the old `POST /run` and `/internal/tool-exec` boundaries.

## Related documentation

- [Runtime architecture](architecture.md)
- [Control plane](control-plane.md)
- [Agent backends](../reference/agent-backends.md)
- [Plugin architecture](plugins.md)
- `services/adapter/README.md`
