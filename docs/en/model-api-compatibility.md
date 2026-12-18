# Model API compatibility

ScienceDiscovery shares the model adapter between Agent, the Swarm gateway,
session naming, paper vision and the Evolve proxy used by IdeaTree. Supported
upstream families are OpenAI Chat Completions, OpenAI Responses and Anthropic
Messages. Swarm and the Python Evolve sidecar keep their internal Chat
Completions contract; the configured upstream family determines the wire request.
Gemini-native and Bedrock-native are outside this initial scope. Gemini through
an OpenAI-compatible provider variant remains available.

## Choose and check

Save the endpoint, model, credential, proxy and protocol in the provider editor.
The protocol choice is persisted, including manual overrides. A hostname or a
model name cannot prove a protocol; an endpoint may support multiple families.
No runtime protocol fallback or automatic chargeable recheck occurs. After
changing endpoint, model, credentials or protocol, explicitly check again.

The connection wizard requires consent before its single basic model request.
In an expanded provider row, select a saved model. The default check sends one
basic request using only the saved protocol. Select the all-protocol matrix and
consent again to check independent capabilities. It sends **up to 12 synthetic requests**:
for each of the three families, one non-streaming basic completion, one streaming
completion, and a two-request tool-call/result round-trip. Tokens may be billed
by the configured provider, even for unsuccessful or truncated responses. No
research task content is used. Checks make no retries and never change the saved
protocol or model. Multiple families can pass simultaneously.

Results report basic completion, streaming text, tool round-trip and usage
independently for each family. A passing basic check does not certify tools or
streaming. A tool check can remain inconclusive when a model elects to answer
without calling the synthetic tool. Usage is available only when usable counts
are actually present; missing/malformed usage is unknown, never a free call or
an exact zero cost. Accounting and benchmark scoring do not require usage to
make progress or score a successful task. IdeaTree keeps measured counts partial and
uses a separately labelled conservative admission reserve (UTF-8 input bytes plus
output ceiling and overhead) for unreported calls. This reserve may pause work
earlier under a token budget; it is never displayed as billed usage or cost.

## Bounds and interpretation

Each basic and streaming attempt gets one probe limit, and the two tool turns
share another. The limit is the model's resolved probe limit: its own
`connectivityTimeoutMs` when it has one, otherwise
`SCIENCE_AGENT_MODEL_CONNECTIVITY_TIMEOUT_MS`, otherwise the 30-second default,
always between 1 and 60 seconds. The entire sequential matrix can therefore
take up to nine times that limit (270 seconds at the default), excluding local
scheduling overhead. Basic output is limited
to 8 tokens for Chat/Messages and 16 for Responses; stream and tool outputs to 64 tokens per request, and response
bodies to 64 KiB per request. Providers can ignore output limits; the byte and
time ceilings still apply. A slow reasoning model may exhaust these small
budgets before it writes any answer: the reply is then truncated at the probe's
own limit, which counts as the endpoint answering, not as evidence that the
model is unusable. API keys and upstream response/error bodies are not included
in probe results.

Authentication/authorization (401/403), rate/quota limits (429), endpoint/model
not found (404), provider errors, network failures and timeouts are distinct
outcomes. Malformed or insufficient response evidence is inconclusive. HTTP 200
alone is insufficient. A check cannot certify the supplier's model identity,
quality, routing or correctness, or fix arbitrary supplier corruption.

The endpoint root retains configured proxy prefixes. A trailing
`/chat/completions`, `/responses` or `/messages` is normalized by the shared
adapter. Messages appends `/v1/messages` unless the root already ends in `/v1`.
Credentials and proxy policy follow the saved configuration. Requests use the
existing protocol-specific authentication headers; no hostname-based header
or endpoint discovery is introduced.

Paper vision translates text and base64 image parts. Messages image input
requires PNG/JPEG/GIF/WebP data URLs; the paper pipeline itself supplies bounded
PNG/JPEG files. A model must explicitly have vision enabled. An unsupported
content part fails precisely instead of dropping the image. Native reasoning
items, Messages thinking signatures, tool IDs and parallel result history stay
attached to assistant history. Truncation remains distinct from completion.

Handwriting reading (the composer's sketchpad) goes through the same proxy and
handler as Evolve, on a grant of its own: one per reading, pinned to the model the
person chose, revoked when the reading ends, with a 12 MB request ceiling for the
image and its spend recorded as `ink-reading`. The model must explicitly have
vision enabled. The reader sends one non-streaming Chat Completions request per
call, so the configured upstream family still determines the wire request; see
[Handwriting and sketches](core/handwriting.md).

The Evolve/IdeaTree HTTP proxy is a non-streaming completion interface; streaming
requests there return a precise limitation. Streaming Agent/Swarm requests use
the existing gateway. That gateway preserves explicit token ceilings, temperature and top_p,
requires requested budgets to fit its configured ceiling, and reports precise
limitations for image input, forced tool choice and unsupported controls. Missing
tool IDs and malformed replay arguments are rejected rather than fabricated.
Unknown model parameters and unsupported tools are rejected
instead of silently discarded. Auxiliary completions have a 4 MiB response
ceiling (paper vision retains its tighter existing limit). Session naming keeps
its existing bounded attempts for provider-specific thinking/temperature
restrictions, within the selected protocol and 30 seconds per attempt; the
default output budget is 16,384 tokens, overridden by `SCIENCE_AGENT_LLM_MAX_TOKENS`
for unary callers that omit an explicit limit (including naming fallback and paper
vision). Explicit caller budgets are preserved; set a suitable configured limit for
providers with lower output caps. Evolve keeps its 20-minute
wall-clock ceiling and run-scoped credentials. Never place credentials in URLs
or public diagnostics.

Benchmark judge scripts and opt-in real-model test proxies are test tooling,
not additional product protocol routers. They keep their declared Chat
Completions interface and are not run by compatibility checks. No new paid-model
PR gate is introduced.

Responses cache accounting reads the native `input_tokens_details.cached_tokens`
and `cache_write_tokens` fields, retaining legacy compatible aliases as a
fallback. Native counts take precedence over zero-filled aliases. See the
[official OpenAI cache guidance](https://developers.openai.com/api/docs/guides/prompt-caching/diagnostics).

## HTTP API

`POST /api/models/:id/test` requires normal API authentication and a JSON body:

```json
{"consent": true, "compatibility": true}
```

Omit `compatibility` for only the selected protocol's basic check. Missing
explicit consent returns HTTP 400 without contacting a provider. The result's
`protocols` array contains `apiProtocol`, `basic`, `streaming`, `tools` and
`usage`; the top-level outcome describes the saved selection's basic check.

The result is kept as the profile's `lastConnectivityTest`, success or failure:
`category`, `message`, `latencyMs`, `providerStatus`, `testedAt`, the tested
`destination` and the `timeoutMs` the probe ran under, plus `protocols` in
compatibility mode. `message` is fixed copy written by the probe, never
provider text. The next test replaces it, editing another profile field does
not clear it, and the profile revision does not move, so the same page may
test again without a new confirmation. `GET /api/models` returns it with each
profile. `DELETE /api/models/:id/test-result` clears it and answers 404 for an
unknown model. Saving credentials alone never invokes these requests.

`POST /api/providers/test-connection` runs the same basic check for a
configuration the user has typed but not saved. Its body carries the provider
fields a save would send plus `model`, and `consent: true` is required exactly
as above. It builds the candidate profile in memory, returns the same result
shape, and neither writes nor caches a provider or a profile, so closing the
add-model form or the first-run wizard after a test leaves the catalog
unchanged.

## Stream and research failure semantics

Normal Agent/Swarm `requestTimeoutMs` remains a response-header timeout. A healthy
stream can continue beyond it; only an explicit caller turn/cancel signal ends
that stream. Compatibility checks retain their independent outer deadlines above.

IdeaTree accepts all three saved protocol families at its public research entry.
The API issues a run-scoped, model-pinned grant to the authenticated Python
sidecar; it never changes the saved protocol or starts research on registration.
A malformed native completion produces a precise HTTP 422 model-response error,
not a connectivity error; IdeaTree does not repeat that deterministic request.
Actual provider 5xx responses retain their original status/cause and existing
bounded retry behavior. A Chat null-content reply is accepted only with explicit
`finish_reason: length`, preserving measured usage and the sidecar's capped-output
diagnosis; it does not establish a successful basic capability check.

A failed IdeaTree call releases its in-flight admission reserve and does not
permanently consume the successful-unreported-call reserve. Its usage stays
unknown: failure is not proof that the provider charged nothing. Successful calls
without valid usage still retain the separately labelled conservative admission
reserve. These bounds cannot certify an exact token bill or hard provider cost cap.

Provider failures retain their HTTP status and JSON or plain-text cause. A
non-object/plain error body is bounded to 2,000 characters and credentials are
redacted; an invalid error envelope is not relabelled as a network failure.

An explicit Responses `server_error` (code or type) inside an HTTP 200 failed
response remains a provider failure (502), eligible for IdeaTree's existing one
bounded 5xx retry. Recognized authentication, rate-limit and invalid-request
codes retain their 401/429/400 classifications. Unknown reported errors remain
422 with their cause, without assuming they are transient. Malformed envelopes
remain deterministic 422 failures. IdeaTree gives an empty or truncated stage the
same single correction a malformed answer gets: the model is asked again, and that
call's reported usage is accounted like any other. A second empty or truncated
answer still fails the stage, with the role named in the reason.

The evolve sidecar follows the same one-correction rule for its own stream calls:
a `model_stream_truncated` 422 is retried once, and if the retry is truncated too
the call fails with the second response's own body.

## Basic limits and setup

The Responses-only basic probe uses16 output tokens because the
[official OpenAI Responses create reference](https://developers.openai.com/api/reference/resources/responses/methods/create)
specifies that minimum. This is documentation-backed behavior, not a live vendor
certification; Azure and other providers were not independently verified. No
arbitrary runtime caller budget is globally clamped to16. Consent shows the
different probe limits before any request; saving or changing scope sends nothing.

A structurally valid reply ending at the synthetic output limit passes the basic
check, with reported usage preserved: the endpoint accepted the key, answered on
the configured protocol, and stopped at a limit the probe itself wrote. A
reasoning model that spends the budget on thinking is the usual case — it
returns `finish_reason: length` with no final text. Authentication, provider and
malformed/empty-response failures still fail. No automatic larger probe is sent.
Tool acknowledgement tolerates case, surrounding whitespace and one
terminal period/exclamation mark; tool ID, arguments, native state and result replay
checks remain strict. Other answer text is inconclusive, not proof of incompatibility.

## Intentional streaming compatibility changes

Compared with main24bd51ca, runtime Agent and Swarm now require nonempty
provider-supplied tool IDs: an omitted or empty ID fails the turn instead of
generating an ID that cannot reliably replay provider history. Chat SSE `[DONE]`
is a transport terminator, not a completion reason. A stream without a
`finish_reason` fails runtime completion (the gateway returns502); capability
checks remain inconclusive. Valid finish reasons, native history/signatures,
parallel tool results and unknown usage retain their existing contracts. This
is an intentional breaking compatibility change for nonconforming providers.
Configure a conforming endpoint; no silent ID fabrication, completion inference
or protocol fallback is offered.
