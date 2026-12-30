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

"""A ``prompt -> text`` completion, routed through the control plane.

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


def _is_truncated_stream(detail: str) -> bool:
    """Whether a 422 is the retriable class: the provider cut the reply off.

    The proxy answers 422 both for this (#1669) and for deterministic rejections
    — malformed JSON, an invalid envelope, the response byte limit — and only the
    first may be re-sent. The class is named on the wire so this decision does not
    have to guess from prose (#1669 review F5, option A).
    """
    try:
        payload = json.loads(detail)
    except (TypeError, ValueError):
        return False
    return isinstance(payload, dict) and payload.get("code") == "model_stream_truncated"
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from typing import Any, Callable, Optional

from .cancellation import stop_reason_of
from .logging_config import get_logger

log = get_logger("completion")


def _retry_after_seconds(value: str) -> float:
    """Read delay-seconds or an HTTP-date, falling back to normal backoff."""
    try:
        seconds = float(value.strip())
    except ValueError:
        try:
            date = parsedate_to_datetime(value)
            seconds = date.timestamp() - time.time() if date.tzinfo is not None else 0.0
        except (ValueError, OverflowError, OSError):
            return 0.0
    return max(0.0, seconds) if math.isfinite(seconds) else 0.0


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
    reasoning: Optional[int] = None


class _CompletionText(str):
    """The reply, plus whether this call ever sent a request.

    Accounting needs the difference: a call cancelled before dispatch cannot
    have been billed, so it must not turn a run whose every dispatched call
    reported its usage into "usage unknown". A plain ``str`` — every other
    return path, and any test double — means the request was sent.
    """

    __slots__ = ("dispatched",)

    def __new__(cls, text: str, *, dispatched: bool) -> "_CompletionText":
        value = super().__new__(cls, text)
        value.dispatched = dispatched
        return value


def dispatched(reply: object) -> bool:
    """Whether the call behind this reply sent a request.

    ``False`` only for the pre-flight cancellation: the run was already
    stopping, so nothing was paid for and nothing about the spend is unknown.
    """
    return bool(getattr(reply, "dispatched", True))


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
    broken_stream_backoff: float = 2.0,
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

    A provider that drops the stream mid-answer answers ``HTTP 422``; that is the
    provider's failure, not the request's, so such a call is retried **once**
    after ``broken_stream_backoff`` seconds regardless of ``max_retries``. Losing
    the expansion instead costs a whole search slot for a transient fault — one
    real run lost 4 of its 8 expansions that way (#1669) — and the retry either
    produces a candidate or costs one more call.

    ``max_tokens`` defaults high because a reasoning model with thinking left on
    spends the budget on hidden tokens and returns an empty reply — and an empty
    reply becomes a failed node, which is indistinguishable from a candidate that
    genuinely would not run. The pre-flight checks refuse a run whose ceiling is
    too low for that reason.
    """
    if not endpoint or not token:
        raise CompletionUnavailable("this run was not given model access")

    def complete(
        prompt: str,
        sink: Optional[Callable[[CompletionUsage], None]] = None,
        on_failure: Optional[Callable[[str], None]] = None,
        on_cancelled: Optional[Callable[[str], None]] = None,
    ) -> str:
        report = sink or on_usage
        # Already stopped: do not send the request at all. Every expansion the
        # search still has queued would otherwise fire a real, paid model call
        # and abandon it half a second later, once per remaining expansion.
        if should_stop is not None and should_stop():
            _report_cancelled(on_cancelled, stop_reason_of(should_stop))
            # Nothing was sent, so nothing can have been billed. The flag keeps
            # the engines from marking an otherwise fully reported total as
            # unknown when a stop lands in this window.
            return _CompletionText("", dispatched=False)
        # Owned by the caller's thread rather than reported from `_call`: the
        # call runs on a daemon thread so it can be abandoned when the run
        # stops, and a thread-local set over there is invisible here.
        failures: list[str] = []
        deadline = time.monotonic() + timeout
        box: list[tuple[str, bool]] = []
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
        prompt: str,
        report: Optional[Callable[[CompletionUsage], None]],
        failures: list[str],
        deadline: float,
    ) -> tuple[str, bool]:
        """``(text, cancelled)``. The flag exists so a stop is not inferred from
        an empty string after the fact: a model that genuinely answered with
        nothing must stay distinguishable from a request that was dropped."""
        body: dict[str, Any] = {
            "max_tokens": max_tokens,
            "messages": [{"content": prompt, "role": "user"}],
        }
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
        def wait(seconds: float) -> bool:
            """Sleep out a backoff. False when the run was stopped or the deadline
            passed, in which case there is nothing left to retry."""
            delay_end = time.monotonic() + max(0.0, seconds)
            while time.monotonic() < delay_end:
                if should_stop is not None and should_stop():
                    return False
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("completion retry deadline exceeded")
                time.sleep(min(0.05, remaining, max(0.0, delay_end - time.monotonic())))
            return True

        try:
            retry_limit = min(max_retries, 2)
            attempt = 0
            retried_broken_stream = False
            # A 422 body has to be read to classify it, and the error that
            # finally ends the call may be a later one. Keep the body together
            # with the status it came with, so a 502 that follows reuses nothing.
            body_seen = {"code": None, "detail": ""}
            while True:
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
                    # A broken stream (422) is the provider failing mid-answer, not
                    # a request that was too large: the same goal produced valid
                    # candidates on the same run just before and after it. It gets
                    # one retry of its own, whatever `max_retries` says, because the
                    # alternative is losing the expansion outright (#1669).
                    if error.code == 422 and not retried_broken_stream:
                        body_seen["code"] = error.code
                        body_seen["detail"] = error.read().decode("utf-8", "replace")[:300]
                        # Only the truncation is re-sent. A structural 422 keeps the
                        # documented single-shot rule (docs/*/model-api-compatibility.md).
                        if _is_truncated_stream(body_seen["detail"]):
                            retried_broken_stream = True
                            # The next attempt owns its own error body, even if
                            # it also answers 422 with a different cause.
                            body_seen = {"code": None, "detail": ""}
                            error.close()
                            log.warning("completion broken stream HTTP 422; retrying once after %ss",
                                        broken_stream_backoff)
                            if not wait(broken_stream_backoff):
                                return "", True
                            continue
                        raise
                    # Everything else keeps the existing pre-completion rule: a valid
                    # empty/capped response is never sent again with the same token
                    # ceiling, and a client error is not transient (429 rate-limit is).
                    if error.code not in {429, 502, 503, 504, 524} or attempt >= retry_limit:
                        raise
                    attempt += 1
                    delay = max(0.0, retry_backoff) * 2 ** (attempt - 1)
                    if error.code == 429 and error.headers is not None:
                        raw_after = error.headers.get("retry-after")
                        if raw_after is not None:
                            delay = max(delay, _retry_after_seconds(raw_after))
                            # Leave the original 429 visible when the provider's cooldown
                            # cannot fit. Waiting to the deadline would send no retry.
                            if delay >= deadline - time.monotonic():
                                raise
                    error.close()
                    log.warning("completion transient HTTP %s; retry %s/2", error.code, attempt)
                    if not wait(delay):
                        return "", True
        except urllib.error.HTTPError as error:
            detail = body_seen["detail"] if body_seen["code"] == error.code \
                else error.read().decode("utf-8", "replace")[:300]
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
            details = usage.get("completion_tokens_details")
            reasoning = details.get("reasoning_tokens") if isinstance(details, dict) else None
            valid = lambda value: (isinstance(value, (int, float)) and not isinstance(value, bool)
                                   and 0 <= value <= 2**53 - 1 and int(value) == value and (isinstance(value, int) or math.isfinite(value)))
            if valid(total) and valid(completion) and total >= completion:
                try:
                    report(CompletionUsage(total=int(total), completion=int(completion),
                                           capped=completion >= max_tokens - 2,
                                           reasoning=int(reasoning) if valid(reasoning) and reasoning <= completion else None))
                except Exception:  # Accounting is best effort; retain the already-paid answer.
                    log.warning("completion usage could not be recorded")
        return _first_text(body), False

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
