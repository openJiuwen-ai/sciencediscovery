# REST API Reference

This page records the key HTTP interfaces used by the current Desktop client, based on `services/api/src/http/index.ts` and types under `packages/schema/src/`. The API has no version prefix or separate stability promise; repository routes and shared schemas are authoritative. External integrations should pin a ScienceDiscovery commit or release and re-check the contract when upgrading.

## Address, authentication, and common responses

- Local default base and bind address: `http://127.0.0.1:4310`.
- Docker default published address: `http://127.0.0.1:4310`.
- With the JiuwenSwarm backend, `:4310` is the adapter front door; it proxies product routes to the API on `:4410`. Authenticated `GET /agent/info` reports the executor and gateway reachability. With Hyperbot (the default in Docker and official 0.4.x packages) or native, the API owns `:4310` directly. See [Agent backends](agent-backends.md).
- `GET /health` and `GET /api/health` do not require authentication.
- The MCP OAuth browser callback `GET /api/mcp/oauth/callback` does not use the local bearer token; it validates a pending, one-time OAuth state and exchanges the authorization code with PKCE.
- Other `/api/*` requests require `Authorization: Bearer <SCIENCE_AGENT_AUTH_TOKEN>`. There is no default token: when the variable is unset the server generates a local service access token on its first start, prints the `Open to sign in` URL and token, and stores it in `<data-dir>/secrets/auth-token`.
- JSON clients send `Content-Type: application/json`; generic JSON bodies are limited to 1,500,000 bytes. Workspace multipart uploads have separate quotas.
- JSON errors contain at least `{"error":"..."}` and may also contain `code` or `details`.

| Status | Current meaning |
|---|---|
| `200` | Successful query, update, delete, or cancel |
| `201` | Project, Session, Run, proxy, upload, or another resource created |
| `400` | Recognized input error, invalid JSON, or invalid query parameter |
| `401` | Missing or incorrect bearer token |
| `404` | Route or resource not found |
| `409` | Resource conflict, read-only Session, referenced or running resource |
| `413` | JSON/multipart body, file, or workspace exceeds its quota |
| `415` | Unsupported media type |
| `500` | Unclassified server error; internal exception details are not returned |

## Health

```bash
curl -fsS http://127.0.0.1:4310/health
```

Without a valid bearer token, `/health` and `/api/health` return HTTP `200` with only `{"service":"sciencediscovery-api","liveness":"ok"}`. The Runner returns only `{"status":"ok"}`. These public responses report liveness and do not probe dependencies. The public API body carries `liveness`, never `status`: `status` in the authenticated body is derived from the Runner, so a reader that gates on `status: "ok"` can only be reading a detail it was authorized to see.

With a valid token, the API returns the deployment details below:

```bash
curl -fsS -H "authorization: Bearer $TOKEN" http://127.0.0.1:4310/health
```

```json
{
  "memoryGraph": "disabled",
  "milestone": "M4",
  "runner": { "status": "ok" },
  "service": "sciencediscovery-api",
  "status": "ok",
  "workspace": {
    "maxFileBytes": 1073741824,
    "maxRequestBytes": 10737418240,
    "maxWorkspaceBytes": 10737418240
  }
}
```

Runner fields come from its health response. If the runner is unavailable, the API still returns HTTP `200` with `status: "degraded"` and `runner.status: "unavailable"`. The three workspace values report API file, API request, and runner-workspace quotas, not output retention; see [Quota levels](configuration.md#quota-levels).

## Projects and Sessions

| Method and path | Request | Success |
|---|---|---|
| `GET /api/projects` | none | `200`, `Project[]` |
| `POST /api/projects` | `CreateProjectRequest` | `201`, root Project fields plus `project` and auto-created `firstSession` |
| `PATCH /api/projects/:projectId` | `{"name":"New name"}` | `200`, updated `Project` |
| `GET /api/projects/:projectId/sessions?state=active|archived|all` | none | `200`, `Session[]`; default `state=active` |
| `POST /api/projects/:projectId/sessions` | `CreateSessionRequest` | `201`, created `Session` |
| `GET /api/sessions/:sessionId/thinking-controls` | none | `200`, `SessionThinkingControls`: the `modes` and `efforts` the Session's effective model accepts, the same choices the composer offers |
| `GET /api/sessions/:sessionId/files` | none | `200`, workspace-file array (root/shallow files first); the response carries `X-Workspace-Files-Truncated: true` when the 500-file scan bound capped the list |
| `POST /api/sessions/:sessionId/workspace/upload?conflict=reject|overwrite|rename` | multipart `file` field | `201`, `WorkspaceUploadResult` |
| `POST /api/sessions/:sessionId/workspace/artifacts` | `{"path":"stats.csv","runId":"<run whose notice lists it>"}` | `201`, `ScientificArtifact` plus the new `ScientificArtifactVersion`; `turnId` is the run recorded on the file's newest revision, falling back to `runId` when that revision does not name a Session run (an aborted write, or a producer such as a paper-analysis job id or a `system` transfer), so the version appears in `artifact-outputs` under its real producer when one is known. An imported file (upload, MCP download, remote compute) answers `409 WORKSPACE_FILE_NOT_RUN_OUTPUT` |

Minimal Project request:

```bash
curl -X POST http://127.0.0.1:4310/api/projects \
  -H "Authorization: Bearer ${SCIENCE_AGENT_AUTH_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"name":"Research plan"}'
```

`CreateProjectRequest` has `name: string` and optional `settingsOverrides`. `CreateSessionRequest` may include `title`, `modelId`, `settingsOverrides`, `approvalMode`, `reviewMode`, `reviewCriteria`, and `specialistId`; see `packages/schema/src/session.ts` for exact types.

Project and Session deletion is not a bodyless DELETE. First request the corresponding `.../deletion-impact`, then submit the returned `targetId` as `confirmationId`. Active runs or a mismatched confirmation make deletion fail.

## Runs and events

| Method and path | Request/query | Success |
|---|---|---|
| `GET /api/sessions/:sessionId/runs` | none | `200`, `SessionRun[]` |
| `POST /api/sessions/:sessionId/runs` | `SendMessageRequest` | `201`, queued `SessionRun` |
| `GET /api/sessions/:sessionId/runs/:runId` | none | `200`, `SessionRun` |
| `GET /api/sessions/:sessionId/runs/:runId/events?after=0` | `Accept: application/json` or `text/event-stream` | `200`, event array or SSE; `after` is non-negative |
| `POST /api/sessions/:sessionId/runs/:runId/cancel` | none | `200`, cancellation result |
| `POST /api/sessions/:sessionId/runs/:runId/send-now` | none | `200`, the `SessionRun`; `404` if unknown, `409` in a read-only Session |
| `GET /api/sessions/:sessionId/artifacts` | none | `200`, Session Artifact array |

A minimal Run requires only `content`:

```json
{
  "content": "Summarize the current research objective and propose the next analysis steps"
}
```

`SendMessageRequest` may also contain `annotationIds`, `references`, `webForceRefresh`, and `uiLocale` (`"zh-CN"` or `"en"`; any other value is rejected with `400`). `uiLocale` is the desktop interface locale used for report language when the request does not explicitly ask for one. `SessionRun.status` can be `queued`, `running`, `blocked`, `completed`, `failed`, `cancelled`, or `interrupted`.

Stop (`POST /api/sessions/:sessionId/runs/current/cancel`) cancels only the current `running`/`blocked` run: the `queued` messages behind it stay in the queue as `queued` and do not start on their own; on an idle queue, Stop only holds the queue (returning `{ "cancelled": false, "sessionId": "..." }`) without touching any waiting row. While the queue is held (`SessionDetail.queuePaused === true`), sending a message delivers and runs it directly (marked `directSend: true`), not behind the old queue; the old waiting rows stay held. `POST /api/sessions/:sessionId/runs/:runId/send-now` backs the desktop queue row's **Send now** when the queue is held and idle: it marks only that waiting row `directSend: true` and schedules it, leaving the other waiting rows held; on a non-waiting row it is idempotent and returns the row. Neither Stop nor `send-now` withdraws a message already written to the conversation, and a directly sent message is answered once. The queue is persisted with the Session, so the held state survives a restart.

## Handwriting and sketches

The composer's sketchpad uses these routes; see [Handwriting and sketches](../core/handwriting.md).

| Method and path | Request/query | Success |
|---|---|---|
| `GET /api/ink` | none | `200`, `InkStatus`: `available`, the `profiles` to choose from, and `why` when reading is not installed |
| `POST /api/sessions/:sessionId/ink/read` | `InkReadRequest` | `200`, `InkReading`; `ok: false` with `why` when the model's answer could not be read |

`InkReadRequest` is `{ modelId, profile?, items?, language?, source }`, where `language` (`zh-CN` or `en`) is the language a drawing is described and the items written in, and `source` is `{ kind: "strokes", strokes }` (at most 400 strokes, 4000 points each and 40 000 in all; a point is `[x, y, pressure, tiltX, tiltY, dt]`) or `{ kind: "workspace-file", path }` (a PNG or JPEG of at most 5 MB inside the Session's workspace). The model must be marked as reading images (`vision`) and have a saved key. Refusals carry a `code`: `400 INK_REQUEST_INVALID`, `404 INK_MODEL_NOT_FOUND` or `INK_FILE_NOT_FOUND`, `409 INK_MODEL_NOT_VISION`, `INK_MODEL_NO_TOKEN` or `INK_BUSY` (one reading per Session at a time), `413 INK_IMAGE_TOO_LARGE`, `502 INK_WORKER_FAILED`, `503 INK_UNAVAILABLE` (the library is not installed), `504 INK_TIMEOUT` (two minutes). The model's spend is recorded in the Session's usage as `ink-reading`.

## Evolution searches

Read-only views of `/evolve-design` runs, plus stopping one and retrying a failed one from its own
persisted goal. New searches are normally started by the agent through the `create_evolve_run`
tool, not by this API. See [Program evolution](../core/evolve.md).

| Method and path | Request/query | Success |
|---|---|---|
| `GET /api/evolve/runs` | none | `200`, evolution run array |
| `GET /api/evolve/runs/:runId/events?after=0` | `after` is a non-negative cursor | `200`, event array or SSE; resume with the last cursor seen |
| `GET /api/evolve/runs/:runId/candidates/:codeHash` | none | `200`, candidate source and its scores |
| `POST /api/evolve/runs/:runId/stop` | none | `200`, stop result |
| `POST /api/evolve/runs/:runId/retry` | none; only a `failed` run in a writable Session | `201`, new run reusing the stored goal; `409` when the run did not fail, the Session is read-only, or a search is already live; `422` with `EVOLVE_RUN_RECORD_INVALID` when the persisted goal is corrupt or incomplete (for example, missing `goal.scorecard.criteria`) |

## Custom MCP servers and Inspector

See [Configure custom MCP servers](../advanced-setup/configure-custom-mcp.md) for the UI workflow. Routes are implemented in `services/api/src/http/custom-mcp.ts`; request/response types are in `packages/schema/src/custom-mcp.ts`. All routes in this table require the local service access token (Bearer token).

| Method and path | Request | Response |
|---|---|---|
| `GET /api/mcp/servers` | none | `200`, `CustomMcpServerDetails[]` |
| `POST /api/mcp/servers` | server configuration | `201`, `CustomMcpServerDetails` |
| `PUT /api/mcp/servers/:id` | complete updated configuration, not a partial PATCH | `200`, `CustomMcpServerDetails` |
| `DELETE /api/mcp/servers/:id` | none | `200`, `{"deleted":true}`; clears configuration references and local OAuth credentials |
| `POST /api/mcp/servers/import` | `{"mcpServers":{"name":{...}}}` | `201`, imported `CustomMcpServerDetails[]`; entire batch validated, imported entries disabled |
| `POST /api/mcp/servers/:id/test` | none | `200`, details including discovered `tools` and optional `error`; can probe a disabled server without enabling it |
| `POST /api/mcp/servers/:id/inspect` | `{"sessionId":"...","toolName":"...","input":{...}}` | `200`, `McpInspectorResult` with `ok`, `invocationId`, `durationMs`, optional `raw`, `result`, `error` |
| `POST /api/mcp/servers/:id/oauth/start` | `{"redirectUrl":"http://127.0.0.1:4310/api/mcp/oauth/callback"}` | `200`, `{authorizationUrl, expiresAt}`; callback must use the application's browser origin |
| `POST /api/mcp/servers/:id/oauth/cancel` | none | `200`, `{"ok":true}`; cancels the pending local authorization attempt |
| `POST /api/mcp/servers/:id/oauth/clear` | none | `200`, `{"ok":true}`; clears local credentials and probes the server again |

Server IDs use `custom-` followed by 12 hexadecimal characters. At most 50 custom servers can be saved; names must be unique ignoring case. Minimal disabled HTTP configuration:

```json
{
  "name": "Research tools",
  "transport": "http",
  "url": "https://mcp.example.com/mcp",
  "enabled": false,
  "timeoutSeconds": 60,
  "authMode": "headers",
  "headers": {}
}
```

`transport` is `stdio`, `http`, or `sse`. STDIO uses `command`, `args`, `cwd`, and `env`; HTTP/SSE uses `url` and `headers`. `timeoutSeconds` defaults to 60 and must be an integer from 1 to 600. OAuth mode accepts `oauth: {clientId, clientSecret, scope, clientMetadataUrl}` and cannot be combined with a manually configured Authorization header. Do not copy placeholder URLs into a live configuration.

`env` and `headers` in responses expose keys with `null` values, not the saved secrets. When updating, `null` retains the previous value **only for the exact same key**; a string (including `""`) replaces it, and an omitted map key removes it. A renamed key therefore needs an explicitly supplied value: sending `null` for a previously unknown key is invalid. The UI blocks saved-key renames until the value is re-entered. OAuth `clientSecret: null` similarly retains its saved value. Access/refresh tokens are never returned in these details.

Connection failures may appear as `error` in an HTTP `200` test result. Governed Inspector failures return `ok: false`; malformed input and failures before a governed invocation may return `400`. Unknown servers return `404`. Inspect the body, not just HTTP success. Inspector requires an enabled server, an existing Session and a discovered tool; it records the explicit manual call without enabling that connector for the Session's Agent.

### OAuth browser callback

| Method and path | Query | Response |
|---|---|---|
| `GET /api/mcp/oauth/callback` | pending `state` plus `code`, or provider `error` | HTML completion page: `200` on success, `400` on invalid/expired state, denied authorization or failed exchange |

This is the exception to local bearer authentication described above, not a general unauthenticated configuration endpoint. OAuth state is single-use and expires after 10 minutes. A callback must originate from a flow initiated via the authenticated start endpoint. Clearing local authorization is not provider-side consent revocation. Remote OAuth endpoints require HTTPS; loopback HTTP is allowed for local development.

## Proxy configuration

All routes below require bearer authentication. See [Configure the network proxy](../advanced-setup/configure-network-proxy.md).

| Method and path | Request | Success |
|---|---|---|
| `GET /api/proxy/settings` | none | `200`, `{defaultPolicy, servers}`; authenticated settings include usable full proxy URLs |
| `PUT /api/proxy/settings` | `{"defaultPolicy":"none"}` or `proxy:<id>` | `200`, updated settings |
| `POST /api/proxy/test` | `{mode: "environment" \| "direct" \| "url", url?, noProxy?}` | Download-source connectivity diagnostic; does not save settings |
| `POST /api/proxy/servers` | `{name, kind, url?}` | `201`, created proxy |
| `PUT /api/proxy/servers/:id` | `{name?, kind?, url?}` | `200`, updated proxy |
| `DELETE /api/proxy/servers/:id` | none | `200`, `{"deleted":"<id>"}`; `409` while referenced |
| `GET /api/mcp/proxy-policies` | none | `200`, `{"policies":{...}}` |
| `PUT /api/mcp/proxy-policies` | `{"policies":{"server-id":"inherit|none|proxy:<id>"}}` | `200`, normalized map |

`GET/PUT /api/proxy/settings` also supports optional `noProxy` (comma-separated bypass hosts); an empty value clears the stored list, so the process environment's `NO_PROXY` applies again. Environment summaries mask proxy credentials.

`kind` is `custom_url`, `environment`, or `system`; `custom_url` requires `url`:

```bash
curl -H "Authorization: Bearer ${SCIENCE_AGENT_AUTH_TOKEN}" \
  http://127.0.0.1:4310/api/proxy/settings

curl -X POST http://127.0.0.1:4310/api/proxy/servers \
  -H "Authorization: Bearer ${SCIENCE_AGENT_AUTH_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"name":"Corporate proxy","kind":"custom_url","url":"http://proxy.company.example:8080"}'
```

Never place real proxy credentials in documentation, scripts, or shell history. The authenticated settings endpoint returns full URLs by current design, so protect the bearer token and browser session like a credential-management interface.
