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

"""What a run lost to the provider, counted rather than only logged (#1669).

An expansion whose call came back as an error is a slot the run paid for and got
no candidate out of. Those used to exist only as free text inside `failures`, so
a run that lost half its budget still reported a plain score and the card could
not say what happened.
"""

from __future__ import annotations

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

from sciencediscovery_evolve import events
from sciencediscovery_evolve.puct_engine import _Reporter


def _bare_reporter() -> _Reporter:
    """The counting fields only: no tree, no domain, no search. The class is
    reached this way in several harnesses here, and the counter must not need a
    whole run to be observable."""
    reporter = object.__new__(_Reporter)
    reporter.dropped_expansions = 0
    reporter.dropped_reasons = []
    return reporter


def test_a_failed_call_is_counted_with_the_provider_reason():
    reporter = _bare_reporter()
    assert reporter._record_provider_loss(
        "this call returned nothing: HTTP 422：{\"error\":\"Model stream did not produce a valid completed response\"}",
    ) is True
    assert reporter.dropped_expansions == 1
    assert reporter.dropped_reasons == [
        "HTTP 422：{\"error\":\"Model stream did not produce a valid completed response\"}",
    ]


def test_an_empty_answer_is_not_a_provider_loss():
    # The model answered with nothing, or spent the ceiling on hidden thinking:
    # that is a prompt/ceiling problem, and counting it as the provider failing
    # the request would send the reader to the wrong fix.
    reporter = _bare_reporter()
    assert reporter._record_provider_loss("the model returned an empty reply") is False
    assert reporter._record_provider_loss("") is False
    assert reporter.dropped_expansions == 0
    assert reporter.dropped_reasons == []


def test_each_lost_expansion_is_counted_once():
    reporter = _bare_reporter()
    reporter._record_provider_loss("this call returned nothing: HTTP 422：broken stream")
    reporter._record_provider_loss("this call returned nothing: HTTP 502：upstream")
    assert reporter.dropped_expansions == 2
    assert len(reporter.dropped_reasons) == 2


def test_the_terminal_event_carries_the_count_and_the_raw_reasons():
    finished = events.search_finished(
        "succeeded", 8, 9, expansions_planned=8,
        dropped_expansions=4, dropped_reasons=["HTTP 422：broken stream"] * 4,
    )
    assert finished["droppedExpansions"] == 4
    assert finished["droppedReasons"] == ["HTTP 422：broken stream"] * 4


def test_the_terminal_event_omits_the_fields_when_nothing_was_lost():
    finished = events.search_finished("succeeded", 8, 9, expansions_planned=8)
    assert "droppedExpansions" not in finished
    assert "droppedReasons" not in finished
