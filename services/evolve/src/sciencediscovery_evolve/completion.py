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

"""Text completions and structured chat turns, routed through the control plane.

The existing callable remains ``prompt -> text``. Its ``chat`` entry point
shares the same credentials, retry/stop gates and accounting while preserving
role history, function calls and provider-specific assistant fields.

**Why not `agentdescent.agents.openai_compatible`.** It builds the same request
and normalises the same reply — including the `content: null` a reasoning model
returns when its whole budget went to hidden thinking — and this file would be a
few lines long if it could be used. It cannot, for one reason: it reads the base
URL and the API key **from the environment**. This process is handed a
run-scoped proxy token instead of a provider key, one per search, and putting
those in `os.environ` would leak them into the candidate: the Seatbelt sandbox
passes `{**os.environ, ...}` to the subprocess, so a model-written program would
be able to read the token for its own run. Passing credentials per call is the
whole point, so the request is built here.

What *is* reused rather than rebuilt: `agentdescent.agents.Usage` counts the
tokens (see `_Usage` in `puct_engine.py`). Transient HTTP retries live here,
shared by both engines and bounded by the same stop gate and call deadline.
"""

from __future__ import annotations

import json
import math
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Optional

from .cancellation import stop_reason_of
from .logging_config import get_logger

log = get_logger("completion")


class CompletionUnavailable(RuntimeError):
    """No model access was configured for this run."""


@dataclass(frozen=True)
class CompletionUsage:
    """What one call cost, and whether it ran out of room.

    ``capped`` is the difference between "the model had nothing to say" and "the
    model never got to the saying part". A reasoning model can spend an entire
    output budget on hidden thinking and return empty content — observed on a
    real deployment at exactly 16001 of 16000 permitted tokens — and without
    this the engine reports an empty reply, which reads as a model that cannot
    write code.
    """

    total: int
    completion: int
    capped: bool


@dataclass(frozen=True)
class ChatRequest:
    """One structured turn; credentials and accounting stay on the existing transport."""

    messages: list[dict[str, Any]]
    tools: list[dict[str, Any]]
    max_tokens: int
    timeout: float


def completion_for(
    endpoint: str,
    token: str,
    *,
    max_tokens: int = 16_000,
    temperature: Optional[float] = None,
    thinking: Optional[str] = None,
    thinking_effort: Optional[str] = None,
    timeout: float = 300.0,
    max_retries: int = 2,
    retry_backoff: float = 0.5,
    on_usage: Optional[Callable[[CompletionUsage], None]] = None,
    should_stop: Optional[Callable[[], bool]] = None,
) -> Callable[[str], str]:
    """Build the callable the engine calls once per mutation.

    ``endpoint`` is absolute and comes from the control plane, which knows its
    own bind address. A sidecar that had to guess it would turn every expansion
    into a failed candidate for a reason that has nothing to do with candidates.

    ``on_usage`` receives what the provider reported, so the token budget gate
    reads what was actually spent rather than an estimate — and so an empty reply
    can be told apart from an exhausted one. The returned callable takes its own
    sink as well: with N expansions in flight there is no such thing as "the last
    call", and blaming one expansion's empty reply on another's token count is
    worse than not explaining it at all.

    ``should_stop`` makes a call abandonable. Without it a stop waits out the
    request, and on a reasoning model rewriting a program that is minutes: the
    user presses stop and watches nothing happen. The request itself cannot be
    cancelled, so it is left to finish on a daemon thread and its answer is
    dropped — the call is already paid for either way, and the difference is
    whether the user is made to wait for it.

    An abandoned call is **not** an empty reply, and the returned callable says
    so through its own ``on_cancelled`` sink rather than through ``on_failure``:
    one is the provider or the ceiling, the other is the run being stopped, and
    recording the second as the first sent readers looking for output that was
    never requested. The two report through separate callbacks on purpose — a
    caller that does not pass ``on_cancelled`` keeps the old silent-empty
    behaviour, and a genuine empty reply still reaches ``on_failure`` only when
    something actually failed.

    ``thinking`` is sent as ``{"type": ...}`` for explicit ``enabled`` or
    ``disabled`` modes. ``auto`` is omitted so the provider's own default
    remains in force. The value comes from the goal rather than being decided
    here — it is a trade the user makes, measured on
    GLM5.2 rewriting a small program: on, ~46k output tokens per call and a
    held-out test score of 0.519; off, ~1.2k and 0.366. Forty times the tokens
    and five times the wall clock for better candidates.

    Leaving it unset sends nothing, which is what a provider that has never
    heard of the field should receive. The option is one-sided anyway: an
    endpoint that does not know it ignores it.

    ``temperature`` is the same story: left unset, nothing is sent and the
    provider's own default applies — observed necessary on a deployment whose
    gateway rejects every value except the one it was configured with
    (``HTTP 400 invalid temperature: only 0.6 is allowed for this model``),
    which turned every mutation call into a failed candidate. A caller that
    wants a specific value can still pass one.

    ``max_tokens`` defaults high because a reasoning model with thinking left on
    spends the budget on hidden tokens and returns an empty reply — and an empty
    reply becomes a failed node, which is indistinguishable from a candidate that
    genuinely would not run. The pre-flight checks refuse a run whose ceiling is
    too low for that reason.
    """
    if not endpoint or not token:
        raise CompletionUnavailable("this run was not given model access")

    def complete(
        prompt: str | ChatRequest,
        sink: Optional[Callable[[CompletionUsage], None]] = None,
        on_failure: Optional[Callable[[str], None]] = None,
        on_cancelled: Optional[Callable[[str], None]] = None,
    ) -> Any:
        report = sink or on_usage
        # Already stopped: do not send the request at all. Every expansion the
        # search still has queued would otherwise fire a real, paid model call
        # and abandon it half a second later, once per remaining expansion.
        if should_stop is not None and should_stop():
            _report_cancelled(on_cancelled, stop_reason_of(should_stop))
            return ""
        # Owned by the caller's thread rather than reported from `_call`: the
        # call runs on a daemon thread so it can be abandoned when the run
        # stops, and a thread-local set over there is invisible here.
        failures: list[str] = []
        deadline = time.monotonic() + (min(timeout, prompt.timeout) if isinstance(prompt, ChatRequest) else timeout)
        box: list[tuple[Any, bool]] = []
        worker = threading.Thread(
            target=lambda: box.append(_call(prompt, report, failures, deadline)),
            daemon=True, name="evolve-completion",
        )
        worker.start()
        while worker.is_alive():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                if on_failure is not None:
                    on_failure("completion call deadline exceeded")
                return ""
            worker.join(min(0.05, remaining))
            if should_stop is not None and should_stop():
                log.info("completion abandoned: the run was stopped")
                _report_cancelled(on_cancelled, stop_reason_of(should_stop))
                return ""
        text, cancelled = box[0] if box else ("", False)
        if cancelled:
            # The worker gave up because the run was stopped, not because the
            # provider failed. Said with its own sink so the caller never files
            # it as "the model returned an empty reply".
            _report_cancelled(on_cancelled, stop_reason_of(should_stop))
            return ""
        if failures and on_failure is not None:
            on_failure(failures[-1])
        return text

    def _call(
        prompt: str | ChatRequest,
        report: Optional[Callable[[CompletionUsage], None]],
        failures: list[str],
        deadline: float,
    ) -> tuple[Any, bool]:
        """``(text, cancelled)``. The flag exists so a stop is not inferred from
        an empty string after the fact: a model that genuinely answered with
        nothing must stay distinguishable from a request that was dropped."""
        structured = isinstance(prompt, ChatRequest)
        ceiling = min(max_tokens, prompt.max_tokens) if structured else max_tokens
        body: dict[str, Any] = {
            "max_tokens": ceiling,
            "messages": prompt.messages if structured else [{"content": prompt, "role": "user"}],
        }
        if structured and prompt.tools:
            body["tools"] = prompt.tools
        if temperature is not None:
            body["temperature"] = temperature
        if thinking in {"enabled", "disabled"}:
            body["thinking"] = {"type": thinking}
        if thinking == "enabled" and thinking_effort:
            body["reasoning_effort"] = thinking_effort
        payload = json.dumps(body).encode("utf-8")
        request = urllib.request.Request(
            endpoint,
            data=payload,
            headers={"authorization": f"Bearer {token}", "content-type": "application/json"},
            method="POST",
        )
        try:
            for attempt in range(max(0, min(max_retries, 2)) + 1):
                if should_stop is not None and should_stop():
                    return "", True
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("completion retry deadline exceeded")
                try:
                    with urllib.request.urlopen(request, timeout=remaining) as response:
                        body = json.loads(response.read().decode("utf-8"))
                    break
                except urllib.error.HTTPError as error:
                    # Retry only pre-completion transient server failures. A
                    # valid empty/capped response and a broken stream (422) are
                    # never sent again with the same token ceiling. 429 is here
                    # because a rate limit is a "not now", not a "not ever": a
                    # burst that trips the per-minute window used to end the
                    # whole search at the analyze phase.
                    if error.code not in {429, 502, 503, 504, 524} or attempt >= min(max_retries, 2):
                        raise
                    error.close()
                    # A rate limit needs a longer pause than a 5xx blip; honour
                    # the server's own answer when it gives one.
                    retry_after = None
                    try:
                        retry_after = float((error.headers or {}).get("retry-after"))
                    except (TypeError, ValueError):
                        retry_after = None
                    base = max(5.0, retry_backoff * 2**attempt) if error.code == 429 else max(0, retry_backoff) * 2**attempt
                    delay = retry_after if retry_after is not None and 0 < retry_after <= 120 else base
                    delay_end = time.monotonic() + delay
                    log.warning("completion transient HTTP %s; retry %s/2 after %.0fs", error.code, attempt + 1, delay)
                    while time.monotonic() < delay_end:
                        if should_stop is not None and should_stop():
                            return "", True
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise TimeoutError("completion retry deadline exceeded")
                        time.sleep(min(0.05, remaining, max(0, delay_end - time.monotonic())))
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", "replace")[:300]
            # Returned rather than raised: a failed model call is a failed
            # expansion, and the node is appended either way. Losing the run
            # because one call failed would throw away everything before it.
            #
            # The reason is *recorded* rather than dropped, though. A call that
            # never came back and a model that answered with nothing are the
            # same empty string here and need opposite fixes — one is the
            # provider, one is the prompt or the token ceiling — and reporting
            # both as "the model returned an empty reply" sends the user to read
            # output that was
            # never produced.
            log.warning("completion failed: HTTP %s %s", error.code, detail)
            failures.append(f"HTTP {error.code}：{detail}")
            return "", False
        except Exception as error:  # noqa: BLE001 - network, timeouts, malformed JSON
            log.warning("completion failed: %s", error)
            failures.append(str(error) or error.__class__.__name__)
            return "", False
        if report is not None:
            usage = body.get("usage") if isinstance(body, dict) else None
            usage = usage if isinstance(usage, dict) else {}
            completion = usage.get("completion_tokens")
            total = usage.get("total_tokens")
            valid = lambda value: (isinstance(value, (int, float)) and not isinstance(value, bool)
                                   and 0 <= value <= 2**53 - 1 and int(value) == value and (isinstance(value, int) or math.isfinite(value)))
            if valid(total) and valid(completion) and total >= completion:
                try:
                    report(CompletionUsage(total=int(total), completion=int(completion),
                                           capped=completion >= ceiling - 2))
                except Exception:  # Accounting is best effort; retain the already-paid answer.
                    log.warning("completion usage could not be recorded")
        if structured:
            choices = body.get("choices") if isinstance(body, dict) else None
            choice = choices[0] if isinstance(choices, list) and choices else {}
            message = choice.get("message") if isinstance(choice, dict) else None
            if not isinstance(message, dict):
                return "", False
            # Never execute a truncated tool batch. Preserve protocol-specific assistant
            # fields (e.g. response_items / signatures) for the next round.
            if choice.get("finish_reason") == "length":
                return {"_error": "the model turn was truncated", "_usage": body.get("usage") or {}}, False
            return {**message, "_usage": body.get("usage") or {}}, False
        return _first_text(body), False

    def chat(
        messages: list[dict[str, Any]], tools: list[dict[str, Any]], *,
        max_tokens: int = max_tokens, timeout: float = timeout,
    ) -> dict[str, Any]:
        failures: list[str] = []
        result = complete(ChatRequest(messages, tools, max_tokens, timeout), on_failure=failures.append)
        if not isinstance(result, dict):
            raise CompletionUnavailable(failures[-1] if failures else "model turn stopped or returned no assistant message")
        return result

    # Keep all existing search engines' prompt -> text callable unchanged.
    complete.chat = chat  # type: ignore[attr-defined]

    return complete


def _report_cancelled(on_cancelled: Optional[Callable[[str], None]], reason: str) -> None:
    """Tell the caller this call was abandoned. Best effort, like accounting:
    the work is already dropped and a raising sink must not turn a stop into a
    crash in the middle of the wind-down."""
    if on_cancelled is None:
        return
    try:
        on_cancelled(reason)
    except Exception:  # noqa: BLE001 - see above
        log.warning("a cancellation notice could not be delivered")


def _first_text(body: object) -> str:
    if not isinstance(body, dict):
        return ""
    choices = body.get("choices")
    if not isinstance(choices, list) or not choices:
        return ""
    message = choices[0].get("message") if isinstance(choices[0], dict) else None
    content = message.get("content") if isinstance(message, dict) else None
    return content if isinstance(content, str) else ""
