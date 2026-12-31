# CLI Reference

This page records the command-line behavior of the ScienceDiscovery single-file launcher and local source mode. For installation procedures, see the [deployment guide](../getting-started/deployment.md).

## Commands

```text
ScienceDiscovery serve [options]       Start the Desktop client, control API and sandbox runner
ScienceDiscovery run [input] [options] Run an Agent task against an already running serve
ScienceDiscovery extract --to <dir>    Extract the embedded runtime without starting services
ScienceDiscovery update [options]      Check for and install a newer build (Linux binary)
ScienceDiscovery version               Print the build and embedded Node / CPython / micromamba versions
ScienceDiscovery help                  Show help
```

Local source mode has no `ScienceDiscovery` single-file launcher. Its CLI client entry point is:

```bash
node services/launcher/dist/main.js run ...
```

## `serve`

Common options:

| Option | Default | Purpose |
| --- | --- | --- |
| `--data-dir <path>` | `./.sciencediscovery-data` | Runtime data directory |
| `--host <address>` | `127.0.0.1` | Desktop client / API bind address |
| `--port <port>` | `4310` | Desktop client / API port |
| `--runner-port <port>` | `4311` | Runner port, loopback only |
| `--env-file <path>` | — | Read `KEY=VALUE` before startup; existing environment values win |
| `--bwrap <path>` | `bwrap` on PATH | Bubblewrap executable |
| `--seatbelt <path>` | `/usr/bin/sandbox-exec` | macOS Seatbelt launcher |
| `--sandbox-provider <p>` | `auto` | `auto`, `bubblewrap`, or `seatbelt` |
| `--skip-sandbox-check` | off | Start the UI without Bubblewrap; sandbox execution is unavailable |
| `--no-scientific-envs` | off | Do not initialize managed scientific environments |
| `--jiuwenswarm` | off | Use the embedded JiuwenSwarm runtime (overrides the package default) |
| `--hyperbot` | off | Use Hyperbot (starts the bundled runtime when the package embeds it; overrides the package default) |
| `--no-jiuwenswarm` | off | Use the native Agent loop; equivalent to `SCIENCE_AGENT_EXECUTOR=native` |

Without `--jiuwenswarm`, `--hyperbot`, or `--no-jiuwenswarm`, `serve` uses the backend declared by the package (Hyperbot in the official 0.4.x installers and Linux binaries); local source started through `scripts/start-stack.sh` also defaults to Hyperbot. See [Configuration reference](configuration.md) for complete environment variables, ports, and storage layout.

The API and Runner bind to loopback by default. If you must expose the API, replace `SCIENCE_AGENT_AUTH_TOKEN` first and use `--host 0.0.0.0` only on a protected network.

## `run`

`run` is the command-line front end for an already running `serve`. It is useful for terminal workflows, scripts, and pipelines.

Start the service first:

```bash
./ScienceDiscovery serve
```

Then run a task from another terminal:

```bash
./ScienceDiscovery run "Analyze the CSV in the current workspace and generate a report"
```

By default it connects to `http://127.0.0.1:4310` and reads the authentication token from the same `--data-dir` used by `serve`. When both commands use the same data directory, no explicit token is normally required.

Agent-generated files are stored under:

```text
<data-dir>/projects/<project-id>/sessions/<session-id>/workspace/
```

They are not written to the shell's current working directory.

### Interactive mode

When invoked directly from a terminal, text mode is the default:

- final answer on stdout;
- progress on stderr;
- permission requests presented interactively.

### Non-interactive mode

When used from a pipe or script, JSONL output is the default. A non-interactive process cannot answer permission cards, so it must pass `--auto-approve` (or `--approval always_allow`) or the run is refused. Automatic approval applies to the tool actions of the run's session; direct host execution after a sandbox failure still needs explicit consent, so a non-interactive run that requests it waits.

To write only the answer to a file, select text output explicitly:

```bash
./ScienceDiscovery run --auto-approve --output text "Explain what a p-value does and does not tell you, in one paragraph" > answer.md
```

For exact options in the current build, use:

```bash
./ScienceDiscovery run --help
```

### Final reply and stop reason

In JSONL mode the last line is a `result` record. Two of its fields are meant for a program that grades or records the answer; the rest describe the run for a person.

| Field | Meaning |
| --- | --- |
| `stopReason` | Why the run stopped, as one of `completed`, `no_answer`, `token_truncated`, `turn_limit`, `failure`, `timeout`, `cancelled`. Read this instead of parsing a message. |
| `finalReply` | The main agent's final reply: the text of its **last model turn only**, or `null` when that turn produced no text. Earlier turns, tool output and thinking are never part of it. |
| `content` | Every assistant text of the run joined together, kept for display. When the model suggested A, called a tool and then chose B, this holds both; when the model never answered, this is a system notice. Do not grade it. |

The two shapes the issue asks for:

A model that suggested A, called a tool and then chose B:

```json
{"type":"result","status":"completed","stopReason":"completed","finalReply":"I choose B.","content":"I suggest A. I choose B.","error":null}
```

A run that ended with no reply from the model:

```json
{"type":"result","status":"completed","stopReason":"no_answer","finalReply":null,"content":"The run completed without a text response.","error":null}
```

`stopReason` comes from the terminal event (`run.completed`, `run.failed` or `run.cancelled`). `timeout` is set by the CLI itself when the run exceeded `--timeout`; a failed run keeps `failure` alongside the finer `error` code, and a run that ran out of model turns reports `turn_limit`. With the Native executor, a turn cut off by the token limit is continued inside the same turn, so a reply that is rescued reads `completed`. A reply the model never finished — the output limit cut it off and no executor recovered it — reads `token_truncated` on `run.failed`, alongside the reply text produced so far in `finalReply`; `no_answer` means the run ended without a reply at all.
### Running without a started service

In a prepared sandbox there is no one to start `serve` first. Pass `--serve` to let `run` start the control API itself when nothing answers at `--host`/`--port`, and stop it again before `run` exits:

```bash
./ScienceDiscovery run --serve --auto-approve --output jsonl "Summarize the methods section of paper.pdf"
```

`--serve` starts only the API the agent runs in, not the sandbox runner or the other services `serve` brings up, so tool execution that needs a runner is unavailable in that mode. When a service is already listening, `--serve` leaves it alone and behaves like a plain `run`. The started API writes its own logs to stderr, so stdout stays one JSON object per line.

The API entry is looked up in this order: `SCIENCE_AGENT_API_ENTRYPOINT`, then the runtime payload the launcher resolved for this invocation (the single-file binary), then a built checkout at `services/api/dist/server.js`. The started API uses the same `--data-dir` and therefore the same authentication token as the `run` that started it.

The started API runs from the same directory `serve` or `scripts/start-stack.mjs` would use: the payload's app root, or the repository root in a checkout. That is where the API looks for `extensions_config.json` and `services/gateway/.venv`, so a checkout's default MCP servers are loaded without further setup. A packaged payload has neither, so `--serve` hands the API its bundled interpreter the way `serve` does (running the payload's first-launch bootstrap when it has one), and its MCP tools work without further setup as well. Values already exported for `SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH` or `SCIENCE_AGENT_GATEWAY_PYTHON_PATH` are passed through unchanged; an exported interpreter skips the bootstrap.

The started API is stopped on every exit path: a successful run, a failed or refused request during project and session setup, Ctrl-C or SIGTERM while the API is still starting, during a run, or while a cancellation is being confirmed. In `jsonl` output a setup failure is one `error` line (the API's own error code, or `SETUP_ERROR`) followed by exit code 1; an interrupt before the run has started is an `error` line with code `INTERRUPTED` and exit code 130 (SIGINT) or 143 (SIGTERM). When the interrupt arrives after the Run has already been created, `run` first asks the backend to cancel it through the confirmation described under "Confirming that a run has stopped" below, and the `INTERRUPTED` line carries `stopConfirmed`, `finalStatus` and, when the stop was not confirmed, `stopConfirmReason`, like a `result` record. A health probe the API never answers is given up after 5 seconds, and a signal ends it immediately.

### Confirming a run has stopped

After `--timeout` expires or the process receives Ctrl-C, `run` asks the backend to cancel and then waits for the backend to report that the run has reached a terminal status. A terminal status is the point after which no further inference request is made for the run. The `result` record then carries three extra fields:

| Field | Meaning |
| --- | --- |
| `stopConfirmed` | `true` when the backend reported a terminal status; `false` when it did not within the confirmation window |
| `finalStatus` | the terminal status the backend reported (`cancelled`, `completed`, `failed` or `interrupted`), or `null` |
| `stopConfirmReason` | present only when `stopConfirmed` is `false`: why the wait was abandoned (not to be confused with `stopReason` above, which says why the run stopped) |

```json
{"type":"result","runId":"…","sessionId":"…","status":"timed_out","stopReason":"timeout","stopConfirmed":true,"finalStatus":"cancelled"}
```

The fields are absent when the run was not cancelled. `run` waits up to 10 seconds for the confirmation; the exit code does not depend on it, so a caller that must know the run makes no further inference request reads `stopConfirmed` rather than the exit code.

### Thinking and reasoning effort

`--thinking` and `--effort` set thinking for the model the run uses. Like `--model`, the choice is saved on the run's session.

| Option | Effect |
| --- | --- |
| `--thinking off` | Turn thinking off |
| `--thinking auto` | Leave thinking to the model's default |
| `--thinking on` | Turn thinking on at the session's current effort |
| `--effort <level>` | Think at `low`, `medium`, `high`, `xhigh`, or `max`; implies `--thinking on` |

The accepted values are exactly the choices the composer offers for that model. They are checked after `--model` is applied and before anything is saved or the run starts. A value the model does not accept fails the command with exit code 1 and a message that lists what the model does accept; in JSONL mode the message is an `error` line with `"code": "THINKING_NOT_ACCEPTED"`. This covers an effort level the model has no stop for, `off` on a model that cannot turn thinking off, and either option on a model without a thinking control. `--effort` together with `--thinking off` or `--thinking auto` is rejected as a contradiction. Without either option, the session's thinking is left as it is.

To compare efforts, run the same task once per level:

```bash
for level in high max; do
  ./ScienceDiscovery run --auto-approve --output text --effort "$level" "Summarize the dataset" > "answer-$level.md"
done
```

Each run records its effective thinking in `settingsSnapshot.thinkingMode` and `settingsSnapshot.thinkingEffort` of `GET /api/sessions/:sessionId/runs/:runId`; the effort applies only when the mode is `enabled`. The Reviewer can have its own effort; that is a setting, not a `run` option. See [Thinking effort per role](runtime-behavior.md#thinking-effort-per-role).

### Model calls a training gateway can tell apart

`--no-auxiliary-calls` and `--model-retries` make a run safe to record through a reinforcement-learning gateway, which must reward one answer per turn and may exclude everything that is not the agent's own reasoning.

| Option | Effect |
| --- | --- |
| `--no-auxiliary-calls` | The run makes no title-generation or context-compaction call. The Session keeps its local provisional title. |
| `--model-retries <n>` | Resends per model turn, `0` to `5`, counted across every layer that can resend it: the transport's own retry on a dropped connection, `429` or `5xx`, the replay of an empty terminal turn, and the replay of an interrupted stream. `0` fails the request on a dropped connection instead of resending it. Without the option, the deployment default `SCIENCE_AGENT_LLM_MAX_RETRIES` applies. |

Every upstream model request carries `x-sd-request-purpose`, one of `main` (the agent's turn), `title`, `compaction` or `probe` (a connection check). An auxiliary request (`title`, `compaction`, `probe`) also echoes the purpose as `metadata.sd_purpose` in an OpenAI-compatible body, so a gateway that reads only the body still sees it; a `main` request is identified by the header and the absence of that metadata. A `main` request carries `x-request-id`, a fresh id per model turn that every resend of the same turn reuses, including the replay of an interrupted stream; a gateway that already recorded an answer for that id can discard the resend. With `--no-auxiliary-calls`, title generation and context compaction make no upstream request on any executor that supports the policy (see below). A value outside `0` to `5` fails the command before a run is created.

Once no layer will resend the turn — the budget is spent, or the gateway declined a replay because the turn already produced visible output or because its stream-replay ceiling was reached — the model gateway answers the request with a non-retryable `400` (`retry-budget-exhausted`) instead of a `5xx`, so the agent-side client does not start a fresh request with a fresh budget and resend a turn the run asked not to resend. A stream that fails after it has started carries the same code in its error event.

**Hyperbot's fixed route does not support these options.** When the executor is Hyperbot and `SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN` is unset, model calls go through the Hyperbot host, which retries under its own deployment settings; no local gateway sees the run's policy. `run` refuses `--model-retries` or `--no-auxiliary-calls` with a `400` before a run is created on that route. The Hyperbot gateway route (`SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN` set) and JiuwenSwarm enforce both.

The same policy is available without the CLI: pass `modelCallPolicy` as `{ "disableAuxiliaryCalls": true, "modelRequestRetries": 0 }` on the JSON input object or on `POST /api/sessions/:sessionId/runs`. A CLI flag overrides the input object, an unknown field or an out-of-range value is a `400`, and the run records what it was given in `modelCallPolicy`.
### Per-run agent limits

Four flags bound this run's main Agent without changing the session or the
service. They are sent as `agentLimits` on the run request and frozen on the
run row, so a later run on the same session starts from the session defaults
again (the default behavior is unchanged).

| Option | Effect |
| --- | --- |
| `--max-turns <n>` | Stop the run after `n` model turns (`1`–`128`); the run fails with the `turn-limit` code |
| `--allowed-tools <a,b>` | Offer the model only these tools (comma-separated, exact names) |
| `--no-subagents` | Withhold the subagent tools (`task`, `list_specialists`, `propose_remote_job`) |
| `--no-human-input` | Never wait for a permission card: a privilege that would need one is refused at once; a non-interactive run no longer needs `--auto-approve` |

A run that hits `--max-turns` ends `failed` with `errorCode: "turn-limit"` on
its `run.failed` event. Limits an executor cannot honor are rejected with HTTP
400 before the run starts (for example `--max-turns` on the JiuwenSwarm
executor, or `--allowed-tools` on Hyperbot's fixed route).

### Local source mode

Use:

```bash
node services/launcher/dist/main.js run ...
```

against the service started by `start-stack.sh`. Address and data-directory rules are the same as single-file mode.

### Docker

`docker compose up` starts the bundled Hyperbot, and the API listens directly on container port `4310`. To use JiuwenSwarm, set `SCIENCE_AGENT_EXECUTOR=jiuwenswarm` in the Compose `.env`. The client still connects through the published port, which then reaches the adapter on `4310` and the API behind it on `4410`.

There is normally no reason to run `run` inside the container. A host-side client can connect to the published port and use the bind-mounted data directory or an explicit token.

## `extract`

```bash
./ScienceDiscovery extract --to <dir>
```

Extracts the runtime embedded in the single file without starting services. It is mainly useful for debugging, inspecting release contents, or preparing a runtime in advance.

## `update`

```bash
./ScienceDiscovery update [--channel release|daily] [--check] [--json] [--data-dir <dir>]
```

Available only in the Linux single-file binary: checks for and installs a newer build. `--channel` selects `release` (default) or `daily`; the choice is saved to `<data-dir>/update-channel` for later runs that omit it. `--check` reports whether an update is available without downloading or replacing anything; `--json` prints one machine-readable result. On other platforms, reinstall from the [official download page](https://sciencediscoveryai.com/) or Releases.

## `version`

```bash
./ScienceDiscovery version
```

Prints the ScienceDiscovery build identifier and embedded runtime versions. See [Binary packaging and releases](../developer-docs/binary-packaging.md) for build-identifier rules.
