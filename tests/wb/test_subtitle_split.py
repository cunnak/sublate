"""subtitle_split 的离线单测：不联网，全部用 StubClient。"""

from __future__ import annotations

from typing import Any

from video_workbench.core.subtitle_split import split_subtitles
from video_workbench.infra.subtitle_cache import SubtitleCache


class StubClient:
    """按脚本逐次返回回复；不联网、不建库。"""

    def __init__(self, replies: list[Any] | None = None) -> None:
        self.model = "stub-model"
        self.base_url = "http://stub"
        self.calls: list[list[dict[str, str]]] = []
        self.kwargs_list: list[dict[str, Any]] = []
        self.replies = list(replies or [])

    @property
    def configured(self) -> bool:
        return True

    def require(self) -> None:
        return None

    def usage_summary(self) -> dict[str, int]:
        return {
            "prompt_tokens": len(self.calls) * 10,
            "completion_tokens": len(self.calls) * 5,
        }

    def chat(self, messages: list[dict[str, str]], **kwargs: Any) -> str:
        self.calls.append([dict(item) for item in messages])
        self.kwargs_list.append(dict(kwargs))
        if self.replies:
            reply = self.replies.pop(0)
            if isinstance(reply, Exception):
                raise reply
            return reply
        return "[]"


def cjk_words(text: str, *, start_ms: int = 0, step_ms: int = 100) -> list[dict[str, Any]]:
    return [
        {
            "text": char,
            "start_ms": start_ms + index * step_ms,
            "end_ms": start_ms + (index + 1) * step_ms,
        }
        for index, char in enumerate(text)
    ]


def test_multi_char_word_timing_survives_split() -> None:
    words = [
        {"text": "你好", "start_ms": 0, "end_ms": 200},
        {"text": "世界", "start_ms": 800, "end_ms": 1000},
    ]
    items = [
        {
            "id": "s1",
            "start_ms": 0,
            "end_ms": 1000,
            "text": "你好世界",
            "words": words,
        }
    ]
    client = StubClient(["你好<br>世界"])

    result = split_subtitles(items, client, max_cjk=2, max_en=2)

    assert result["skipped"] is False
    assert result["after_count"] == 2
    assert [seg["text"] for seg in result["segments"]] == ["你好", "世界"]
    assert [(seg["start_ms"], seg["end_ms"]) for seg in result["segments"]] == [
        (0, 200),
        (800, 1000),
    ]
    assert [word["text"] for word in result["segments"][0]["words"]] == ["你好"]
    assert [word["text"] for word in result["segments"][1]["words"]] == ["世界"]


def test_without_word_timestamps_is_skipped_by_default() -> None:
    items = [
        {"id": "s1", "start_ms": 0, "end_ms": 1000, "text": "第一句字幕。"},
        {"id": "s2", "start_ms": 1000, "end_ms": 2000, "text": "第二句字幕。"},
    ]
    client = StubClient(["不应被调用"])

    result = split_subtitles(items, client)

    assert result["skipped"] is True
    assert result["reason"] == "no_word_timestamps"
    assert result["before_count"] == 2
    assert result["after_count"] == 2
    assert [seg["text"] for seg in result["segments"]] == ["第一句字幕。", "第二句字幕。"]
    assert result["estimated_timestamps"] is False
    assert client.calls == []


def test_allow_no_words_estimates_uniform_timestamps() -> None:
    items = [{"id": "s1", "start_ms": 0, "end_ms": 400, "text": "一二三四"}]
    client = StubClient(["一二<br>三四"])

    result = split_subtitles(items, client, max_cjk=2, max_en=2, allow_no_words=True)

    assert result["skipped"] is False
    assert result["estimated_timestamps"] is True
    assert [seg["text"] for seg in result["segments"]] == ["一二", "三四"]
    assert [(seg["start_ms"], seg["end_ms"]) for seg in result["segments"]] == [
        (0, 200),
        (200, 400),
    ]
    assert all(seg["words"] for seg in result["segments"])
    prompt = client.calls[0][1]["content"]
    assert "一二三四" in prompt
    assert "start_ms" not in prompt


def test_invalid_first_reply_is_corrected_via_feedback() -> None:
    text = "一二三四五六七八"
    items = [
        {
            "id": "s1",
            "start_ms": 0,
            "end_ms": 800,
            "text": text,
            "words": cjk_words(text),
        }
    ]
    client = StubClient(["一二三四五六七八", "一二三四<br>五六七八"])

    result = split_subtitles(items, client, max_cjk=4, max_en=2)

    assert len(client.calls) == 2
    assert any("上一轮输出不合规" in message["content"] for message in client.calls[1])
    assert result["failed"] == []
    assert [seg["text"] for seg in result["segments"]] == ["一二三四", "五六七八"]


def test_two_invalid_replies_degrade_to_rule_split() -> None:
    text = "一二三四五六七八"
    items = [
        {
            "id": "s1",
            "start_ms": 0,
            "end_ms": 800,
            "text": text,
            "words": cjk_words(text),
        }
    ]
    client = StubClient(["一二三四五六七八", "一二三四五六七八"])

    result = split_subtitles(items, client, max_cjk=4, max_en=2)

    assert len(client.calls) == 2
    assert result["failed"]
    assert result["failed"][0]["code"] == "SPLIT_INVALID"
    assert result["warnings"]
    assert "".join(seg["text"] for seg in result["segments"]) == text
    assert all(len(seg["text"]) <= 4 for seg in result["segments"])


def test_second_run_hits_cache_without_new_calls(tmp_path: Any) -> None:
    items = [
        {
            "id": "s1",
            "start_ms": 0,
            "end_ms": 400,
            "text": "一二三四",
            "words": cjk_words("一二三四"),
        }
    ]
    cache = SubtitleCache(tmp_path)
    first = StubClient(["一二<br>三四"])

    result_first = split_subtitles(items, first, max_cjk=2, max_en=2, cache=cache)

    assert result_first["after_count"] == 2
    assert len(first.calls) == 1
    assert list(tmp_path.rglob("*.json"))

    second = StubClient(["不应被调用"])
    result_second = split_subtitles(items, second, max_cjk=2, max_en=2, cache=cache)

    assert second.calls == []
    assert [seg["text"] for seg in result_second["segments"]] == ["一二", "三四"]
    assert result_second["usage"].get("prompt_tokens", 0) == 0


def test_cancel_keeps_rule_split_and_aggregates_usage() -> None:
    text = "一二三四五六七八"
    items = [
        {
            "id": "s1",
            "start_ms": 0,
            "end_ms": 800,
            "text": text,
            "words": cjk_words(text),
        }
    ]
    client = StubClient(["一二"])

    def cancel() -> bool:
        return bool(client.calls)

    result = split_subtitles(
        items,
        client,
        max_cjk=4,
        max_en=2,
        concurrency=1,
        chunk_chars=2,
        cancel=cancel,
    )

    assert len(client.calls) == 1
    assert any(item["code"] == "CANCELED" for item in result["failed"])
    assert any("已取消" in warning for warning in result["warnings"])
    assert "".join(seg["text"] for seg in result["segments"]) == text
    assert result["usage"] == {"prompt_tokens": 10, "completion_tokens": 5}


def test_empty_input_returns_zero_counts_without_calls() -> None:
    client = StubClient(["不应被调用"])

    result = split_subtitles([], client)

    assert result["skipped"] is False
    assert result["before_count"] == 0
    assert result["after_count"] == 0
    assert result["segments"] == []
    assert client.calls == []


def test_thirty_short_chinese_lines_pass_the_similarity_guard() -> None:
    from video_workbench.core import subtitle_split as ssplit

    lines = [f"第{i}句短中文。" for i in range(1, 31)]
    original = "".join(lines)

    ratio, problems = ssplit._check_lines(lines, original, max_cjk=22, max_en=16)

    assert ratio >= ssplit.SIMILARITY_THRESHOLD
    assert problems == []

    # 分段之间多出来的空白不该被算成"改了原文"。
    spaced_ratio, spaced_problems = ssplit._check_lines(
        lines, " ".join(lines), max_cjk=22, max_en=16
    )
    assert spaced_ratio >= ssplit.SIMILARITY_THRESHOLD
    assert spaced_problems == []


def test_rate_limit_exhaustion_reports_llm_rate_limit_code(monkeypatch) -> None:
    from video_workbench.core import subtitle_concurrency as sconc
    from video_workbench.core import subtitle_split as ssplit
    from video_workbench.infra.llm import ChatError

    client = StubClient([])

    def always_429(messages, **kwargs):
        raise ChatError("LLM_RATE_LIMIT", "429 too many requests")

    monkeypatch.setattr(client, "chat", always_429)

    real_run = sconc.run_batches_concurrently

    def run_without_retry(groups, run_group_fn, **kwargs):
        # 只把重试旋钮调到 0，并发循环本体仍是真货。
        kwargs.setdefault("cooldowns", ())
        kwargs.setdefault("max_rate_limit_retries", 0)
        kwargs.setdefault("sleep", lambda seconds: None)
        return real_run(groups, run_group_fn, **kwargs)

    monkeypatch.setattr(ssplit, "run_batches_concurrently", run_without_retry)

    text = "一二三四五六七八"
    items = [{"id": "s1", "start_ms": 0, "end_ms": 800, "text": text, "words": cjk_words(text)}]

    result = split_subtitles(items, client, max_cjk=4, max_en=2, concurrency=1, chunk_chars=2)

    assert any(item["code"] == "LLM_RATE_LIMIT" for item in result["failed"])
    assert any("限流重试耗尽" in str(warning) for warning in result["warnings"])


def test_skip_branch_reports_model_and_usage() -> None:
    client = StubClient(["不应被调用"])
    items = [{"id": "s1", "start_ms": 0, "end_ms": 800, "text": "没有词级时间码"}]

    result = split_subtitles(items, client)

    assert result["skipped"] is True
    assert result["model"] == "stub-model"
    assert result["usage"] == {}
    assert client.calls == []


def test_cache_hit_without_pieces_does_not_raise_unbound_local(tmp_path, monkeypatch) -> None:
    from video_workbench.core import subtitle_split as ssplit

    text = "一二三四五六七八"
    items = [{"id": "s1", "start_ms": 0, "end_ms": 800, "text": text, "words": cjk_words(text)}]
    cache = SubtitleCache(tmp_path)

    first = split_subtitles(
        items,
        StubClient(["一二\n三四\n五六\n七八"]),
        max_cjk=4,
        max_en=2,
        concurrency=1,
        cache=cache,
    )
    assert first["segments"]

    # 缓存命中后切片为空，会走降级分支读 last_error；它必须在分支之前就绑定。
    monkeypatch.setattr(ssplit, "_pieces_from_breaks", lambda units, breaks: [])

    result = split_subtitles(
        items,
        StubClient([]),
        max_cjk=4,
        max_en=2,
        concurrency=1,
        cache=cache,
    )

    assert any(item["code"] == "SPLIT_INVALID" for item in result["failed"])


def test_split_reports_thinking_warning() -> None:
    client = StubClient(["一二\n三四\n五六\n七八"])
    client.thinking_protocol = "off"
    client.reasoning_tokens = 700
    text = "一二三四五六七八"
    items = [{"id": "s1", "start_ms": 0, "end_ms": 800, "text": text, "words": cjk_words(text)}]

    result = split_subtitles(items, client, max_cjk=4, max_en=2, concurrency=1)

    codes = [item["code"] for item in result["warnings"] if isinstance(item, dict)]
    assert codes == ["THINKING_NOT_SUPPRESSED"]
