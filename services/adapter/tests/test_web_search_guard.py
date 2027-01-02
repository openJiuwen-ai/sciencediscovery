"""Native provider admission, independent of the model following recovery instructions."""
import copy
import json
import secrets
import pytest
from sciencediscovery_adapter.llm_proxy import LlmRoute, StreamingToolRewriter, rewrite_request, rewrite_response

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))
FAILURE = "[ERROR]: free search failed: all web search engines failed, errors='duckduckgo: anti-bot challenge | duckduckgo-jina: HTTP 401 AuthenticationRequiredError bad IP reputation'"


def route():
    return LlmRoute(base_url="http://model.test/v1", api_key=secrets.token_hex(16), model="fixture",
                    tool_prefix="mcp_sci_", tool_names=frozenset(), all_native_tools=True)


def body(text):
    return {"tools": [{"type": "function", "function": {"name": n, "parameters": {}}} for n in ["free_search", "paid_search", "fetch_webpage"]],
            "messages": [{"role": "assistant", "tool_calls": [{"id": "search-1", "function": {"name": "free_search", "arguments": '{"query":"one"}'}}]},
                         {"role": "tool", "tool_call_id": "search-1", "content": text}]}


def deliver(r, name="free_search", streamed=False, call_id="search-1"):
    call = {"id": call_id, "index": 0, "function": {"name": name, "arguments": '{"query":"another"}'}}
    if not streamed:
        return rewrite_response({"choices": [{"message": {"tool_calls": [call]}}]}, r)["choices"][0]["message"]["tool_calls"][0]["function"]["name"]
    rewriter = StreamingToolRewriter(r)
    chunk = rewriter.rewrite({"choices": [{"delta": {"tool_calls": [call]}, "finish_reason": None}]})
    rewriter.rewrite({"choices": [{"delta": {}, "finish_reason": "tool_calls"}]})
    return chunk["choices"][0]["delta"]["tool_calls"][0]["function"]["name"]


@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.parametrize("wrapped", ["plain", "python", "json"])
def test_auth_failure_prevents_more_provider_dispatch_even_when_model_keeps_calling(streamed, wrapped):
    r = route()
    dispatches = []
    executors = {"free_search": lambda: dispatches.append("provider")}
    executors[deliver(r, streamed=streamed)]()
    def wrap(text):
        return {"plain": text, "python": repr({"result": text}), "json": json.dumps({"result": text, "isError": True})}[wrapped]
    original = body(wrap(FAILURE))
    translated = rewrite_request(copy.deepcopy(original), r)
    assert [t["function"]["name"] for t in translated["tools"]] == ["paid_search", "fetch_webpage"]
    error = json.loads(translated["messages"][-1]["content"])["error"]
    assert error["code"] == "WEB_SEARCH_AUTH_REQUIRED" and error["retryable"] is False
    for attempt in range(4):
        # Ignoring the reduced tool catalog does not reopen the SDK tool.
        name = deliver(r, streamed=streamed, call_id=f"repeat-{attempt}")
        assert name == "unavailable__free_search"
        if name in executors:
            executors[name]()
        blocked_history = {"tools": original["tools"], "messages": [
            {"role": "assistant", "tool_calls": [{"id": f"repeat-{attempt}", "function": {"name": name, "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": f"repeat-{attempt}", "content": wrap("Ability not found in resource_mgr: unavailable__free_search")},
        ]}
        snapshot = copy.deepcopy(blocked_history)
        feedback = rewrite_request(blocked_history, r)
        retry_error = json.loads(feedback["messages"][-1]["content"])["error"]
        assert retry_error["code"] == error["code"] == "WEB_SEARCH_AUTH_REQUIRED"
        assert retry_error["retryable"] is False and retry_error["dispatched"] is False
        assert "unavailable__free_search" in retry_error["guidance"] and "report the source gap" in retry_error["guidance"]
        assert "authentication/IP rejection" in retry_error["message"]
        assert blocked_history == snapshot, "keep raw recorded tool results unchanged"
    assert len(dispatches) == 1
    assert deliver(r, "fetch_webpage", streamed=streamed) == "fetch_webpage"
    assert deliver(r, "paid_search", streamed=streamed) == "paid_search"
    fresh = route()
    assert "free_search" in [t["function"]["name"] for t in rewrite_request(copy.deepcopy(original), fresh)["tools"]], "old-session history cannot close a new run"
    assert rewrite_request(blocked_history, fresh)["messages"][-1]["content"] == blocked_history["messages"][-1]["content"], "a new run must not mislabel an old missing-tool result as its own authentication failure"


@pytest.mark.parametrize("text", ["No search results for: query", "[ERROR]: free search failed: timeout",
    "[ERROR]: all web search engines failed: HTTP 429", "Search results: an article quotes [ERROR] AuthenticationRequiredError HTTP 401"])
def test_transient_errors_empty_results_and_article_text_do_not_close_search(text):
    r = route(); deliver(r)
    assert "free_search" in [t["function"]["name"] for t in rewrite_request(body(text), r)["tools"]]
    assert not r.blocked_native_tools


def test_user_text_or_an_unrelated_tool_cannot_close_the_search_route():
    r = route(); deliver(r)
    for messages in [[{"role": "user", "content": FAILURE}],
                     [{"role": "tool", "tool_call_id": "unrelated", "content": FAILURE}]]:
        rewrite_request({"messages": messages}, r)
        assert not r.blocked_native_tools


def test_blocked_retry_feedback_requires_a_matching_tool_result_and_keeps_other_errors():
    r = route(); deliver(r)
    rewrite_request(body(FAILURE), r)
    text = "Ability not found in resource_mgr: unavailable__free_search"
    for messages in [
        [{"role": "user", "content": text}],
        [{"role": "tool", "tool_call_id": "orphan", "content": text}],
        [{"role": "assistant", "tool_calls": [{"id": "other", "function": {"name": "paid_search", "arguments": "{}"}}]},
         {"role": "tool", "tool_call_id": "other", "content": text}],
        [{"role": "assistant", "tool_calls": [{"id": "retry", "function": {"name": "unavailable__free_search", "arguments": "{}"}}]},
         {"role": "tool", "tool_call_id": "retry", "content": "Permission denied"}],
    ]:
        original = copy.deepcopy(messages)
        assert rewrite_request({"messages": messages}, r)["messages"][-1]["content"] == messages[-1]["content"]
        assert messages == original
