"""Round 4 regression tests: honesty gate, AI/chat/research crash fixes, pipeline audit."""

from __future__ import annotations

import asyncio
import json
from datetime import date, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest

from ai.chat.intent import looks_like_order_intent
from ai.chat.loop import (
    _NO_TOOLS_WRAPUP,
    TextChunk,
    _flatten_for_no_tools,
    run_chat_loop,
)
from ai.chat.memory_extract import extract_memories_from_turn
from ai.chat.tools import TOOL_DEFINITIONS, execute_tool
from ai.insights import generate_insight_paragraph
from ai.llm import openai_compat
from ai.llm.base import LLMMessage, ToolCall, ToolSpec
from ai.llm.openai_compat import OpenAICompatibleLLM
from ai.llm.structured import (
    REASONING_MIN_MAX_TOKENS,
    complete_for_extraction,
    effective_max_tokens,
)
from ai.perception.context import _compact_decision_score
from ai.reflection.service import _parse_reflection, run_reflection
from ai.research import jobs as research_jobs
from db import lane_stats
from db.base import connect as _connect
from signals import pipeline_audit as pa
from signals.decision_scorer import score_features
from signals.push import _la_content_state
from signals.strategy_stats import strategy_conviction

# ---------------------------------------------------------------------------
# Part 1 — Honesty gate (strategy_stats, decision_scorer, push, context/tools)
# ---------------------------------------------------------------------------


def test_strategy_conviction_gates_win_prob_and_emits_sufficient_on_real_artifact() -> None:
    dip = strategy_conviction("dip_buy")
    assert dip is not None
    assert dip["validated"] == "validated"
    assert dip["win_prob"] == dip["win_rate"] == 0.558
    assert dip["sufficient"] is True
    assert dip["n_samples"] == dip["n_setups"] == 21462

    drift = strategy_conviction("earnings_drift")
    assert drift is not None
    assert drift["validated"] == "validated"
    assert drift["win_prob"] == drift["win_rate"] == 0.572
    assert drift["sufficient"] is True
    assert drift["n_samples"] == 6624

    # strong-unverified, pilot, and exploratory MUST withhold bare win_prob
    refined = strategy_conviction("dip_refined")
    assert refined is not None
    assert refined["validated"] == "strong-unverified"
    assert refined["win_prob"] is None
    assert refined["win_rate"] == 0.558
    assert refined["sufficient"] is False
    assert refined["n_samples"] == 8180

    steep = strategy_conviction("steepyc_dip")
    assert steep is not None
    assert steep["validated"] == "strong-unverified"
    assert steep["win_prob"] is None
    assert steep["sufficient"] is False

    pilot = strategy_conviction("vix_spike")
    assert pilot is not None
    assert pilot["validated"] == "pilot"
    assert pilot["win_prob"] is None
    assert pilot["sufficient"] is False

    exploratory = strategy_conviction("session_node_spy")
    assert exploratory is not None
    assert exploratory["validated"] == "exploratory"
    assert exploratory["win_prob"] is None
    assert exploratory["sufficient"] is False


def test_decision_scorer_withholds_ev_and_ci_for_insufficient_bucket() -> None:
    from research.dataset_io import feature_names

    names = feature_names()
    numeric = [n for n in names if not n.startswith("entry_context_") and not n.startswith("vs_sma")]
    preprocessing = {
        "numeric_features": numeric,
        "medians": {n: 0.0 for n in numeric},
        "means": {n: 0.0 for n in numeric},
        "stds": {n: 1.0 for n in numeric},
        "entry_context_categories": [
            "pullback",
            "dip_below_trend",
            "breakout",
            "momentum",
            "neutral",
        ],
    }
    coefficients = {n: 0.0 for n in names}
    coefficients["rsi_14"] = 2.0
    artifacts = {
        "model": {
            "intercept": 0.0,
            "coefficients": coefficients,
            "feature_names": names,
            "preprocessing": preprocessing,
        },
        "calibrator": {"A": 1.0, "B": 0.0},
        # Insufficient n=8 buckets with noisy EV/CI that MUST be withheld.
        "ev_table": [
            {
                "bin_lo": 0.0,
                "bin_hi": 1.0,
                "n": 8,
                "wilson_ci_lo": 0.20,
                "wilson_ci_hi": 0.90,
                "ev": 9.5,
                "sufficient": False,
            }
        ],
        "meta": {
            "base_rate": 0.5,
            "brier": 0.25,
            "n_samples": 8,
            "data_source": "test.db",
            "honesty": {"low_confidence": True},
        },
    }
    features = {
        "rsi_14": 2.0,
        "atr_14": 1.0,
        "dist_from_sma50_pct": 0.0,
        "dist_from_sma200_pct": 0.0,
        "dist_from_52w_high_pct": 0.0,
        "prior_return_1d": 0.0,
        "prior_return_3d": 0.0,
        "prior_return_5d": 0.0,
        "pct_change_1d": 0.0,
        "pct_change_5d": 0.0,
        "pct_change_21d": 0.0,
        "vol_vs_avg_20": 0.0,
        "gap_prior": 0.0,
        "dist_from_high_252": 0.0,
        "rel_strength_21": 0.0,
        "entry_context": "breakout",
        "vs_sma50": "above",
        "vs_sma200": "above",
    }

    result = score_features(features, artifacts)
    assert result["sufficient"] is False
    assert result["ev_pct"] is None
    assert result["ci_low"] is None
    assert result["ci_high"] is None


def _proposal_with_score(score: dict[str, Any] | None) -> dict[str, Any]:
    return {
        "id": "paper_r4",
        "symbol": "AAPL",
        "side": "buy",
        "qty": 5,
        "order_type": "market",
        "proposal": {
            "symbol": "AAPL",
            "side": "buy",
            "qty": 5,
            "order_type": "market",
        },
        "score": score,
    }


def test_la_content_state_allows_validated_strategy_and_blocks_edgeless_or_unverified() -> None:
    # 1. Validated Norgate strategy (dip_buy) passes through with winProb/nSamples/evPct
    #    and never mislabels ev_ci_pct as ciLow.
    dip = strategy_conviction("dip_buy")
    state = _la_content_state(_proposal_with_score(dip), status="pending")
    assert "calibration" not in state
    assert state["winProb"] == 0.558
    assert state["nSamples"] == 21462
    assert state["evPct"] == 0.59
    assert state["validated"] == "validated"
    assert "ciLow" not in state

    # 2. Legacy persisted validated strategy dict (missing sufficient & n_samples) falls back to n_setups.
    legacy_strategy = {
        "basis": "strategy_backtest",
        "validated": "validated",
        "win_prob": 0.572,
        "ev_pct": 0.89,
        "ev_ci_pct": [0.43, 1.28],
        "n_setups": 6624,
    }
    legacy_state = _la_content_state(_proposal_with_score(legacy_strategy), status="pending")
    assert "calibration" not in legacy_state
    assert legacy_state["winProb"] == 0.572
    assert legacy_state["nSamples"] == 6624
    assert "ciLow" not in legacy_state

    # 3. strong-unverified / pilot strategy -> unproven even if win_prob was set manually.
    for bad_val in ("strong-unverified", "pilot", "exploratory"):
        unverified = {
            "basis": "strategy_backtest",
            "validated": bad_val,
            "win_prob": 0.58,
            "ev_pct": 0.88,
            "n_setups": 8000,
            "sufficient": True,
        }
        st = _la_content_state(_proposal_with_score(unverified), status="pending")
        assert st["calibration"] == "unproven", bad_val
        assert "winProb" not in st
        assert "evPct" not in st

    # 4. Validated strategy with sufficient=False -> unproven.
    insuff_strat = {
        "basis": "strategy_backtest",
        "validated": "validated",
        "win_prob": 0.558,
        "ev_pct": 0.59,
        "sufficient": False,
    }
    st_insuff = _la_content_state(_proposal_with_score(insuff_strat), status="pending")
    assert st_insuff["calibration"] == "unproven"
    assert "winProb" not in st_insuff
    assert "evPct" not in st_insuff

    # 5. Generic edgeless scorer (sufficient=True, low_confidence=True) -> unproven!
    edgeless_generic = {
        "win_prob": 0.61,
        "ev_pct": 1.2,
        "ci_low": 0.52,
        "n_samples": 900,
        "sufficient": True,
        "low_confidence": True,
    }
    st_edgeless = _la_content_state(_proposal_with_score(edgeless_generic), status="pending")
    assert st_edgeless["calibration"] == "unproven"
    assert "winProb" not in st_edgeless
    assert "evPct" not in st_edgeless

    # 6. Confident generic scorer (sufficient=True, low_confidence=False) -> passes through.
    good_generic = dict(edgeless_generic, low_confidence=False)
    st_good = _la_content_state(_proposal_with_score(good_generic), status="pending")
    assert "calibration" not in st_good
    assert st_good["winProb"] == 0.61
    assert st_good["ciLow"] == 0.52
    assert st_good["nSamples"] == 900
    assert st_good["evPct"] == 1.2


def test_compact_decision_score_marks_low_confidence_unproven() -> None:
    raw = {
        "win_prob": 0.61,
        "ev_pct": 1.1,
        "ci_low": 0.50,
        "ci_high": 0.72,
        "sufficient": True,
        "low_confidence": True,
        "n_samples": 1200,
        "base_rate": 0.52,
        "brier": 0.249,
        "top_factors": [{"name": "rsi_14", "direction": "bullish"}],
    }
    out = _compact_decision_score(raw)
    assert out == {
        "top_factors": [{"name": "rsi_14", "direction": "bullish"}],
        "calibration": "unproven",
    }
    assert "win_prob" not in out
    assert "ev" not in out


def test_get_context_tool_description_is_honest() -> None:
    desc = TOOL_DEFINITIONS["get_context"]["description"]
    assert "the calibrated decision score" not in desc.lower()
    assert "unproven" in desc.lower()
    assert "low_confidence" in desc


# ---------------------------------------------------------------------------
# Part 2A — MAX_ITERATIONS tool-loop degrade & openai_compat._build_payload
# ---------------------------------------------------------------------------


def test_flatten_for_no_tools_removes_tool_roles_and_coalesces_users() -> None:
    convo = [
        LLMMessage(role="system", content="SYS"),
        LLMMessage(role="user", content="Analyze NVDA"),
        LLMMessage(
            role="assistant",
            content="",
            tool_calls=(ToolCall(id="c1", name="get_context", arguments={"symbol": "NVDA"}),),
        ),
        LLMMessage(
            role="tool",
            content='{"price": 130}',
            tool_call_id="c1",
            name="get_context",
        ),
        LLMMessage(
            role="assistant",
            content="Checking news and flow.",
            tool_calls=(
                ToolCall(id="c2", name="query", arguments={"resource": "flow"}),
                ToolCall(id="c3", name="web_search", arguments={"q": "NVDA"}),
            ),
        ),
        LLMMessage(role="tool", content="flow ok", tool_call_id="c2", name="query"),
        LLMMessage(role="tool", content="news ok", tool_call_id="c3", name="web_search"),
    ]
    flat = _flatten_for_no_tools(convo)

    assert [m.role for m in flat] == ["system", "user", "assistant", "user", "assistant", "user"]
    assert all(not m.tool_calls and m.tool_call_id is None for m in flat)
    assert flat[0].content == "SYS"
    assert flat[1].content == "Analyze NVDA"
    assert "get_context" in flat[2].content
    assert "[Tool result (get_context)]" in flat[3].content
    assert flat[4].content == "Checking news and flow."
    assert "[Tool result (query)]: flow ok" in flat[5].content
    assert "[Tool result (web_search)]: news ok" in flat[5].content
    assert _NO_TOOLS_WRAPUP in flat[5].content


def test_flatten_for_no_tools_leaves_plain_convo_verbatim() -> None:
    convo = [
        LLMMessage(role="system", content="SYS"),
        LLMMessage(role="user", content="Hello"),
    ]
    assert _flatten_for_no_tools(convo) == convo


def test_openai_build_payload_sanitizes_direct_tool_messages() -> None:
    llm = OpenAICompatibleLLM(
        provider="deepseek",
        api_key="sk-test",
        base_url="https://api.deepseek.com",
        model="deepseek-chat",
    )
    convo = [
        LLMMessage(role="system", content="SYS"),
        LLMMessage(role="user", content="Q"),
        LLMMessage(
            role="assistant",
            content="",
            tool_calls=(ToolCall(id="c1", name="get_context", arguments={}),),
        ),
        LLMMessage(role="tool", content="result1", tool_call_id="c1", name="get_context"),
        LLMMessage(role="tool", content="result2", name="orphan"),
    ]
    payload = llm._build_payload(convo, max_tokens=500)
    msgs = payload["messages"]
    assert all(m["role"] != "tool" for m in msgs)
    assert all("tool_calls" not in m and "tool_call_id" not in m for m in msgs)
    assert [m["role"] for m in msgs] == ["system", "user", "assistant", "user"]
    assert "result1" in msgs[-1]["content"] and "result2" in msgs[-1]["content"]


@pytest.mark.asyncio
async def test_run_chat_loop_max_iterations_degrade_succeeds_against_strict_provider(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When MAX_ITERATIONS triggers _degrade_no_tools, a strict OpenAI/DeepSeek/Anthropic
    server that 422s on role='tool' or consecutive user roles accepts the flattened payload."""
    seen_complete_bodies: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        if "tools" in body:
            # Always request another tool call until iteration cap is hit.
            return httpx.Response(
                200,
                json={
                    "choices": [
                        {
                            "finish_reason": "tool_calls",
                            "message": {
                                "role": "assistant",
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": "call_loop",
                                        "type": "function",
                                        "function": {
                                            "name": "ping",
                                            "arguments": "{}",
                                        },
                                    }
                                ],
                            },
                        }
                    ]
                },
            )
        # No-tools degrade call: strictly validate message structure.
        seen_complete_bodies.append(body)
        msgs = body["messages"]
        non_sys = [m for m in msgs if m["role"] != "system"]
        for i, m in enumerate(non_sys):
            if m["role"] == "tool" or "tool_calls" in m or "tool_call_id" in m:
                return httpx.Response(422, json={"error": {"message": "orphan tool message"}})
            if i > 0 and non_sys[i - 1]["role"] == m["role"]:
                return httpx.Response(422, json={"error": {"message": "consecutive same role"}})
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": "Synthesized final answer."},
                    }
                ]
            },
        )

    real_client = httpx.Client

    def factory(*args: Any, **kwargs: Any) -> httpx.Client:
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(*args, **kwargs)

    monkeypatch.setattr(openai_compat.httpx, "Client", factory)
    llm = OpenAICompatibleLLM(
        provider="deepseek",
        api_key="sk-test",
        base_url="https://api.deepseek.com",
        model="deepseek-chat",
    )
    # Disable streaming so complete_tools + complete are exercised cleanly.
    monkeypatch.setattr(llm, "stream_tools", None)

    async def fake_execute(name: str, args: dict[str, Any]) -> dict[str, Any]:
        return {"ok": True, "tool": name}

    convo = [
        LLMMessage(role="system", content="SYS"),
        LLMMessage(role="user", content="Check status"),
    ]
    events = [
        ev
        async for ev in run_chat_loop(
            llm,
            convo,
            [ToolSpec(name="ping", description="ping")],
            execute=fake_execute,
            max_iterations=2,
        )
    ]
    assert len(seen_complete_bodies) == 1
    chunks = [e.text for e in events if isinstance(e, TextChunk)]
    assert chunks == ["Synthesized final answer."]


# ---------------------------------------------------------------------------
# Part 2B — DeepSeek max_tokens floor & raw-JSON reflection lesson leak
# ---------------------------------------------------------------------------


def test_complete_for_extraction_enforces_reasoning_token_floor() -> None:
    captured: list[int] = []

    class _StubLLM:
        def __init__(self, provider: str, model: str = "", _model: str = "") -> None:
            self.provider = provider
            if model:
                self.model = model
            if _model:
                self._model = _model

        def complete_json(self, messages: Any, *, max_tokens: int, temperature: float) -> str:
            captured.append(max_tokens)
            return "{}"

    msgs = [LLMMessage(role="user", content="extract json")]

    complete_for_extraction(_StubLLM("deepseek", _model="deepseek-chat"), msgs, max_tokens=400)
    complete_for_extraction(
        _StubLLM("openrouter", model="deepseek/deepseek-r1"), msgs, max_tokens=800
    )
    complete_for_extraction(_StubLLM("lmstudio", _model="qwen-thinking-27b"), msgs, max_tokens=500)
    complete_for_extraction(_StubLLM("openai", model="o1-reasoner"), msgs, max_tokens=1024)
    complete_for_extraction(_StubLLM("deepseek", _model="deepseek-chat"), msgs, max_tokens=6000)
    complete_for_extraction(_StubLLM("openai", _model="gpt-4o"), msgs, max_tokens=800)

    assert captured == [
        REASONING_MIN_MAX_TOKENS,
        REASONING_MIN_MAX_TOKENS,
        REASONING_MIN_MAX_TOKENS,
        REASONING_MIN_MAX_TOKENS,
        6000,
        800,
    ]
    assert effective_max_tokens(_StubLLM("anthropic", _model="claude-sonnet"), 1024) == 1024


def test_parse_reflection_never_leaks_truncated_raw_json_as_lesson() -> None:
    truncated = '{"summary": "Good day", "lessons": [{"title": "Cut'
    summary, lessons = _parse_reflection(truncated)
    assert summary == truncated
    assert lessons == []

    plain = "Not JSON at all"
    summary2, lessons2 = _parse_reflection(plain)
    assert summary2 == plain
    assert lessons2 == []

    valid = json.dumps(
        {"summary": "Solid discipline.", "lessons": [{"title": "Stops", "content": "Honor stops."}]}
    )
    summary3, lessons3 = _parse_reflection(valid)
    assert summary3 == "Solid discipline."
    assert lessons3 == [{"title": "Stops", "content": "Honor stops."}]


def test_run_reflection_uses_2000_budget_and_stores_no_lesson_on_bad_json(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen_max_tokens: list[int] = []
    stored_candidates: list[Any] = []

    class _DeepSeekStub:
        provider = "deepseek"
        _model = "deepseek-reasoner"

        def complete_json(self, messages: Any, *, max_tokens: int, temperature: float) -> str:
            seen_max_tokens.append(max_tokens)
            return '{"summary": "truncated'

    monkeypatch.setattr("ai.reflection.service.get_llm", lambda: _DeepSeekStub())
    monkeypatch.setattr("ai.reflection.service._build_reflection_context", lambda: "{}")
    monkeypatch.setattr(
        "ai.reflection.service.judge_and_store",
        lambda cands: stored_candidates.extend(cands) or [],
    )
    monkeypatch.setattr("ai.reflection.service.run_journal_review", lambda: {"lessons_seeded": 0})
    monkeypatch.setattr(
        "ai.reflection.service.save_reflection_run",
        lambda *, summary, lessons: {"id": "ref1", "summary": summary, "lessons": lessons},
    )

    run = run_reflection()
    assert seen_max_tokens == [4096]
    assert stored_candidates == []
    assert run["lessons"] == []


def test_memory_extract_uses_1024_budget(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[int] = []

    class _OpenAIStub:
        provider = "openai"
        _model = "gpt-4o"

        def complete_json(self, messages: Any, *, max_tokens: int, temperature: float) -> str:
            seen.append(max_tokens)
            return '{"memories": []}'

    monkeypatch.setattr("ai.chat.memory_extract.get_llm", lambda model=None: _OpenAIStub())
    monkeypatch.setattr("ai.chat.memory_extract._already_known_block", lambda: "none")

    out = extract_memories_from_turn(
        user_text="I always trim half at +2R.",
        assistant_text="Noted.",
        session_id="s1",
    )
    assert out == []
    assert seen == [1024]


@pytest.mark.asyncio
async def test_insights_uses_1024_and_4096_floor_for_deepseek(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: list[int] = []

    class _Stub:
        def __init__(self, provider: str, model: str) -> None:
            self.provider = provider
            self._model = model

        async def acomplete(self, messages: Any, *, max_tokens: int = 1024) -> str:
            seen.append(max_tokens)
            return "Insight paragraph."

    monkeypatch.setattr("ai.insights._memory_context_for_snapshot", lambda _snap: [])
    snap = {"account": {}, "positions": [], "open_orders": [], "analytics": {}}

    monkeypatch.setattr("ai.insights.get_llm", lambda: _Stub("openai", "gpt-4o"))
    await generate_insight_paragraph(snap)

    monkeypatch.setattr("ai.insights.get_llm", lambda: _Stub("deepseek", "deepseek-reasoner"))
    await generate_insight_paragraph(snap)

    assert seen == [1024, 4096]


# ---------------------------------------------------------------------------
# Part 2C — start_research / submit_research_job live event-loop scheduling
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_submit_research_job_inside_running_loop_completes_not_zombie(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    research_jobs._jobs.clear()
    monkeypatch.setattr(
        research_jobs,
        "run_research",
        lambda **kw: {"artifact_id": 101, "report": {"title": "NVDA Brief"}, "markdown": "ok"},
    )
    monkeypatch.setattr(research_jobs, "notify", AsyncMock(return_value={}))

    job_id = research_jobs.submit_research_job(topic="NVDA thesis", symbol="nvda", depth="quick")
    job = research_jobs.get_job(job_id)
    assert job is not None

    for _ in range(50):
        if job.status in ("completed", "failed"):
            break
        await asyncio.sleep(0.02)

    assert job.status == "completed"
    assert job.artifact_id == 101


@pytest.mark.asyncio
async def test_start_research_chat_tool_awaits_enqueue_and_completes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    research_jobs._jobs.clear()
    monkeypatch.setattr(
        research_jobs,
        "run_research",
        lambda **kw: {"artifact_id": 202, "report": {"title": "AAPL Deep"}, "markdown": "ok"},
    )
    monkeypatch.setattr(research_jobs, "notify", AsyncMock(return_value={}))

    res = await execute_tool(
        "start_research",
        {"topic": "AAPL earnings setup", "symbol": "aapl", "depth": "quick"},
    )
    assert res["status"] == "queued"
    job = research_jobs.get_job(res["job_id"])
    assert job is not None

    for _ in range(50):
        if job.status in ("completed", "failed"):
            break
        await asyncio.sleep(0.02)

    assert job.status == "completed"
    assert job.artifact_id == 202


# ---------------------------------------------------------------------------
# Part 2D — call/put false positive in ai/chat/intent.py
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "prompt",
    [
        "buy 2 AAPL 200 calls expiring Friday",
        "close my NVDA puts",
        "sell to close my SPY 550C",
        "propose an option order for TSLA 250 call",
        "buy to open 3 QQQ 480P",
        "roll my AAPL 200 calls to next month",
        "trim 2 NVDA 140C contracts",
        "open 1 SPY 550 put expiring Friday",
        "close my position",
        "Buy 100 shares of NVDA",
    ],
)
def test_looks_like_order_intent_true_positives(prompt: str) -> None:
    assert looks_like_order_intent(prompt) is True, prompt


@pytest.mark.parametrize(
    "prompt",
    [
        "put NVDA on my watchlist",
        "when is the earnings call",
        "earnings call tomorrow",
        "what do you call this setup",
        "what do you call this pattern",
        "put together a brief",
        "put together a macro summary",
        "when do SPY options expire?",
        "what is the open interest on AAPL 200 calls?",
        "did SPY close above the 550 call wall?",
        "show me unusual call flow on NVDA",
        "What is P/E ratio?",
    ],
)
def test_looks_like_order_intent_no_false_positives(prompt: str) -> None:
    assert looks_like_order_intent(prompt) is False, prompt


# ---------------------------------------------------------------------------
# Part 2E — pipeline_audit._engine_deploy_proxy oldest-first index fix
# ---------------------------------------------------------------------------


def _seed_lane(db: Path, lane: str, day_str: str, counter: str, value: float) -> None:
    lane_stats.init_lane_stats_tables(db)
    with _connect(db) as conn:
        conn.execute(
            "INSERT INTO lane_stats (lane, date, counter, value, updated_at) "
            "VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(lane, date, counter) DO UPDATE SET value = excluded.value",
            (lane, day_str, counter, float(value), "seed"),
        )
        conn.commit()


def test_engine_deploy_proxy_picks_oldest_date_not_newest(tmp_path: Path) -> None:
    db = tmp_path / "audit.db"
    today = date(2026, 7, 17)
    days = pa._trailing_trading_days(today, 6)  # newest-first list of trading days
    oldest = days[-1]
    newest = days[0]
    assert oldest < newest

    for d in days:
        _seed_lane(db, "setup_scan", d.isoformat(), "ran", 1)
        _seed_lane(db, "setup_scan", d.isoformat(), "registered", 1)

    proxy = pa._engine_deploy_proxy(db_path=db)
    assert proxy == oldest

    # Because oldest is >= grace trading days before today, a sibling expected lane
    # that has 0 attempts and 0 output (miswired from birth) MUST now fire!
    msg = pa.rule_never_worked(today, db)
    assert msg is not None
    assert "never produced lifetime output" in msg

    # Conversely, if deploy_proxy is within the grace window (e.g. yesterday),
    # a zero-attempt lane must NOT fire prematurely.
    fresh_db = tmp_path / "fresh.db"
    yesterday = today - timedelta(days=1)
    _seed_lane(fresh_db, "setup_scan", yesterday.isoformat(), "ran", 1)
    _seed_lane(fresh_db, "setup_scan", yesterday.isoformat(), "registered", 1)
    assert pa._engine_deploy_proxy(db_path=fresh_db) == yesterday
    assert pa.rule_never_worked(today, fresh_db) is None
