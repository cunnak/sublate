"""P2-05：字幕批级磁盘缓存 + 全局术语表预扫描。

这两块都不该把主流程带崩：缓存坏了只当没命中，模型输出坏了只当没上下文。
所以这一组除了正常路径，重点钉「坏输入 / 坏磁盘 / 断网」三条腿都只退化不抛。
"""

from __future__ import annotations

import json

from video_workbench.core.subtitle_context import (
    extract_context,
    fingerprint_segments,
    format_reference_block,
    sample_segments_text,
)
from video_workbench.infra.subtitle_cache import CACHE_VERSION, SubtitleCache

SEGMENTS = [
    {"id": "s1", "text": "第一句：量化交易系统里，回测框架很重要。"},
    {"id": "s2", "text": "第二句：我们用 LightGBM 做因子打分。"},
    {"id": "s3", "text": "第三句：今天的重点是回测和因子。"},
]

GOOD_REPLY = json.dumps(
    {
        "domain": "量化交易",
        "tone": "科普",
        "terms": [
            {"term": "回测框架", "aliases": ["backtest"], "translation": "回测框架"},
            {"term": "LightGBM", "translation": "LightGBM"},
            {"term": "因子", "translation": "因子"},
        ],
    },
    ensure_ascii=False,
)


class FakeChat:
    """和 ChatClient 同形的假客户端：只记调用次数，不联网。"""

    def __init__(
        self, reply: str = GOOD_REPLY, *, configured: bool = True, model: str = "fake-model"
    ):
        self.reply = reply
        self.configured = configured
        self.model = model
        self.calls = 0
        self.requests: list[dict] = []

    def chat(self, messages, **kwargs):
        self.calls += 1
        self.requests.append({"messages": messages, **kwargs})
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply


# ------------------------------------------------------------------ 缓存本体


def test_round_trip_write_then_read_hits(tmp_path):
    cache = SubtitleCache(tmp_path)
    key = cache.make_key("context", model="m", prompt_hash="p", payload={"a": 1})
    assert cache.get("context", key) is None
    cache.set("context", key, {"domain": "x"}, model="m")
    assert cache.get("context", key) == {"domain": "x"}
    assert (cache.hits, cache.misses) == (1, 1)
    assert (cache.root / "context" / f"{key}.json").is_file()


def test_make_key_is_order_insensitive_but_model_and_payload_sensitive():
    first = SubtitleCache.make_key("context", model="m", prompt_hash="p", payload={"a": 1, "b": 2})
    reordered = SubtitleCache.make_key(
        "context", model="m", prompt_hash="p", payload={"b": 2, "a": 1}
    )
    other_model = SubtitleCache.make_key(
        "context", model="m2", prompt_hash="p", payload={"a": 1, "b": 2}
    )
    other_payload = SubtitleCache.make_key("context", model="m", prompt_hash="p", payload={"a": 9})
    assert first == reordered
    assert first != other_model
    assert first != other_payload


def test_expired_entry_is_deleted_on_get(tmp_path):
    cache = SubtitleCache(tmp_path, ttl_days=-1)
    key = cache.make_key("context", model="m", prompt_hash="p", payload={})
    cache.set("context", key, {"domain": "stale"})
    assert cache.get("context", key) is None
    assert not (cache.root / "context" / f"{key}.json").exists()
    assert cache.misses == 1


def test_corrupt_entry_is_a_miss_and_gets_removed(tmp_path):
    cache = SubtitleCache(tmp_path)
    key = cache.make_key("context", model="m", prompt_hash="p", payload={})
    path = cache.root / "context" / f"{key}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{ not json", encoding="utf-8")
    assert cache.get("context", key) is None
    assert not path.exists()


def test_entry_with_wrong_version_is_a_miss(tmp_path):
    cache = SubtitleCache(tmp_path)
    key = cache.make_key("context", model="m", prompt_hash="p", payload={})
    path = cache.root / "context" / f"{key}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"v": CACHE_VERSION + 1, "expires_at": 9999999999, "data": 1}),
        encoding="utf-8",
    )
    assert cache.get("context", key) is None


def test_bad_namespace_or_key_is_rejected_without_touching_disk(tmp_path):
    cache = SubtitleCache(tmp_path)
    assert cache.get("../../etc", "a" * 64) is None
    assert cache.get("context", "not-a-sha") is None
    cache.set("context", "not-a-sha", {"x": 1})
    assert not cache.root.exists()


def test_disabled_cache_writes_nothing_and_always_misses(tmp_path):
    cache = SubtitleCache(tmp_path, enabled=False)
    key = cache.make_key("context", model="m", prompt_hash="p", payload={})
    cache.set("context", key, {"domain": "x"})
    assert cache.get("context", key) is None
    assert not cache.root.exists()
    assert cache.misses == 1


def test_stats_lists_entries_and_clear_removes_them(tmp_path):
    cache = SubtitleCache(tmp_path)
    for index in range(2):
        key = cache.make_key("context", model="m", prompt_hash="p", payload={"i": index})
        cache.set("context", key, {"domain": index})
    stats = cache.stats()
    assert stats["files"] == 2
    assert stats["bytes"] > 0
    assert stats["expired"] == 0

    cleared = cache.clear()
    assert cleared["removed"] == 2
    assert cleared["freed_bytes"] > 0
    assert cache.stats()["files"] == 0


def test_prune_expired_keeps_live_entries(tmp_path):
    stale = SubtitleCache(tmp_path, ttl_days=-1)
    stale_key = stale.make_key("context", model="m", prompt_hash="p", payload={"k": "stale"})
    stale.set("context", stale_key, {"domain": "stale"})

    live = SubtitleCache(tmp_path, ttl_days=7)
    live_key = live.make_key("context", model="m", prompt_hash="p", payload={"k": "live"})
    live.set("context", live_key, {"domain": "live"})

    assert live.prune_expired() == 1
    assert live.get("context", live_key) == {"domain": "live"}
    assert not (live.root / "context" / f"{stale_key}.json").exists()


# ------------------------------------------------------------------ 上下文抽取


def test_fingerprint_ignores_ids_and_tracks_text():
    a = fingerprint_segments([{"id": "a", "text": "同一句"}])
    b = fingerprint_segments([{"id": "b", "text": "同一句"}])
    c = fingerprint_segments([{"id": "a", "text": "另一句"}])
    assert a == b
    assert a != c


def test_sample_text_keeps_order_and_respects_the_cap():
    segments = [{"text": f"第{i}句" + "啊" * 20} for i in range(200)]
    sample = sample_segments_text(segments, max_chars=300)
    assert 0 < len(sample) <= 300
    assert sample.startswith("第0句")


def test_extract_context_fills_prompt_placeholders():
    client = FakeChat()
    extract_context(
        SEGMENTS,
        client,
        title="标题",
        description="简介",
        summary_hint="提示",
        prompt_template="$title|$description|$summary_hint|$lines",
    )
    assert len(client.requests) == 1
    user = client.requests[0]["messages"][1]["content"]
    assert user.startswith("标题|简介|提示|")
    assert "第一句" in user
    assert client.requests[0]["json_mode"] is True


def test_extract_context_caches_across_calls(tmp_path):
    cache = SubtitleCache(tmp_path)
    client = FakeChat()
    first = extract_context(SEGMENTS, client, cache=cache)
    assert first["calls"] == 1
    assert first["from_cache"] is False
    assert first["domain"] == "量化交易"
    assert first["raw_glossary"]["LightGBM"] == "LightGBM"

    second = extract_context(SEGMENTS, client, cache=cache)
    assert second["calls"] == 0
    assert second["from_cache"] is True
    assert second["domain"] == "量化交易"
    assert second["raw_glossary"] == first["raw_glossary"]
    assert client.calls == 1


def test_extract_context_cache_key_tracks_title_and_model(tmp_path):
    cache = SubtitleCache(tmp_path)
    client = FakeChat()
    extract_context(SEGMENTS, client, title="标题 A", cache=cache)
    extract_context(SEGMENTS, client, title="标题 B", cache=cache)
    assert client.calls == 2

    other = FakeChat(model="another-model")
    extract_context(SEGMENTS, other, title="标题 A", cache=cache)
    assert other.calls == 1


def test_extract_context_degrades_when_client_is_unconfigured(tmp_path):
    cache = SubtitleCache(tmp_path)
    client = FakeChat(configured=False)
    result = extract_context(SEGMENTS, client, cache=cache)
    assert result["calls"] == 0
    assert result["domain"] == ""
    assert result["terms"] == []
    assert client.calls == 0


def test_extract_context_degrades_on_bad_json_and_does_not_cache(tmp_path):
    cache = SubtitleCache(tmp_path)
    client = FakeChat(reply="这不是 JSON")
    first = extract_context(SEGMENTS, client, cache=cache)
    assert first["calls"] == 1
    assert first["domain"] == ""
    assert first["terms"] == []

    second = extract_context(SEGMENTS, client, cache=cache)
    assert second["calls"] == 1
    assert client.calls == 2


def test_extract_context_never_raises_when_chat_raises(tmp_path):
    client = FakeChat(reply=RuntimeError("网络断了"))
    result = extract_context(SEGMENTS, client)
    assert result["calls"] == 1
    assert result["domain"] == ""
    assert result["terms"] == []


def test_extract_context_skips_model_call_when_auto_glossary_is_off():
    client = FakeChat()
    result = extract_context(SEGMENTS, client, auto_glossary=False)
    assert result["calls"] == 0
    assert client.calls == 0


def test_extract_context_survives_a_broken_cache(tmp_path):
    class BrokenCache:
        def make_key(self, *args, **kwargs):
            return "0" * 64

        def get(self, *args, **kwargs):
            raise OSError("磁盘坏了")

        def set(self, *args, **kwargs):
            raise OSError("磁盘坏了")

    client = FakeChat()
    result = extract_context(SEGMENTS, client, cache=BrokenCache())
    assert result["calls"] == 1
    assert result["domain"] == "量化交易"


def test_extract_context_user_glossary_wins_and_goes_first():
    client = FakeChat(
        reply=json.dumps(
            {
                "domain": "量化",
                "tone": "科普",
                "terms": [
                    {"term": "回测", "translation": "模型译名"},
                    {"term": "因子", "translation": "因子"},
                ],
            },
            ensure_ascii=False,
        )
    )
    result = extract_context(SEGMENTS, client, glossary={"回测": "用户译名"})
    terms = [item["term"] for item in result["terms"]]
    assert terms[0] == "回测"
    assert result["raw_glossary"]["回测"] == "用户译名"
    assert result["raw_glossary"]["因子"] == "因子"


def test_extract_context_tolerates_dirty_term_shapes():
    client = FakeChat(
        reply=json.dumps(
            {
                "domain": "x",
                "tone": "y",
                "terms": ["裸字符串", {"source": "别名式", "target": "译名"}, {"term": ""}, 42],
            },
            ensure_ascii=False,
        )
    )
    result = extract_context(SEGMENTS, client)
    assert [item["term"] for item in result["terms"]] == ["裸字符串", "别名式"]
    assert result["raw_glossary"]["别名式"] == "译名"


# ------------------------------------------------------------------ reference 渲染


def test_format_reference_block_renders_domain_tone_and_terms():
    block = format_reference_block(
        {"domain": "量化交易", "tone": "科普", "raw_glossary": {"回测": "回测"}}
    )
    assert block.startswith("<reference>")
    assert block.endswith("</reference>")
    assert "题材：量化交易" in block
    assert "语气：科普" in block
    assert "- 回测 => 回测" in block


def test_format_reference_block_extra_glossary_overrides_and_extra_context_appends():
    block = format_reference_block(
        {"domain": "", "tone": "", "raw_glossary": {"回测": "模型译名"}, "extra_context": "第一批"},
        extra_context="第二批",
        glossary_pairs=[("回测", "用户译名")],
    )
    assert "- 回测 => 用户译名" in block
    assert "补充要求：第一批；第二批" in block


def test_format_reference_block_is_empty_for_empty_context():
    assert format_reference_block(None) == ""
    assert format_reference_block({}) == ""


def test_extract_context_accepts_single_pass_generator():
    client = FakeChat()
    result = extract_context((seg for seg in SEGMENTS), client, title="量化视频")
    assert result["calls"] == 1
    assert result["domain"] == "量化交易"
    assert result["title"] == "量化视频"
    assert len(client.requests) == 1


def test_extract_context_parses_string_glossary_entries():
    client = FakeChat(configured=False)
    result = extract_context(
        SEGMENTS,
        client,
        glossary=["向量数据库=Vector DB", "大模型＝LLM", "回测->Backtest"],
        auto_glossary=False,
    )
    assert result["raw_glossary"] == {
        "向量数据库": "Vector DB",
        "大模型": "LLM",
        "回测": "Backtest",
    }
    assert [item["term"] for item in result["terms"]] == ["向量数据库", "大模型", "回测"]


def test_format_reference_block_renders_title_aliases_bare_terms_and_dedupes_extra():
    block = format_reference_block(
        {
            "title": "量化科普第一期",
            "domain": "量化交易",
            "tone": "科普",
            "terms": [
                {"term": "LightGBM", "aliases": ["LGBM"], "translation": ""},
                {"term": "回测", "aliases": ["backtest"], "translation": "模型译名"},
            ],
            "raw_glossary": {"回测": "模型译名"},
            "extra_context": "注意专名",
        },
        extra_context="注意专名",
        glossary_pairs=[("回测", "用户译名")],
    )
    assert "标题：量化科普第一期" in block
    assert "- LightGBM（别名：LGBM）" in block
    assert "- 回测（别名：backtest） => 用户译名" in block
    assert block.count("注意专名") == 1
